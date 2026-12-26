use crate::relay::event::Event;
use rusqlite::types::Value;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Deserialize)]
pub struct Filter {
    pub ids: Option<Vec<String>>,
    pub authors: Option<Vec<String>>,
    pub kinds: Option<Vec<u64>>,
    pub since: Option<u64>,
    pub until: Option<u64>,
    pub limit: Option<usize>,
    /// Generic tag filters: #e, #p, #d, etc.
    /// During deserialization we capture any field starting with '#'.
    #[serde(flatten)]
    pub generic_tags: HashMap<String, Vec<String>>,
}

impl Filter {
    /// Check if an event matches this filter in memory (for live fan-out).
    /// AND across fields, OR within each field.
    pub fn matches(&self, event: &Event) -> bool {
        // ids — prefix match
        if let Some(ref ids) = self.ids {
            if !ids.iter().any(|prefix| event.id.starts_with(prefix)) {
                return false;
            }
        }

        // authors — prefix match
        if let Some(ref authors) = self.authors {
            if !authors.iter().any(|prefix| event.pubkey.starts_with(prefix)) {
                return false;
            }
        }

        // kinds
        if let Some(ref kinds) = self.kinds {
            if !kinds.contains(&event.kind) {
                return false;
            }
        }

        // since
        if let Some(since) = self.since {
            if event.created_at < since {
                return false;
            }
        }

        // until
        if let Some(until) = self.until {
            if event.created_at > until {
                return false;
            }
        }

        // Generic tag filters (#e, #p, #d, etc.)
        for (key, values) in &self.generic_tags {
            // key is like "#e", "#p", etc.
            if !key.starts_with('#') || key.len() < 2 {
                continue;
            }
            let tag_name = &key[1..];
            let event_tag_values: Vec<&str> = event
                .tags
                .iter()
                .filter(|t| t.first().map(|s| s.as_str()) == Some(tag_name))
                .filter_map(|t| t.get(1).map(|s| s.as_str()))
                .collect();

            if !values.iter().any(|v| event_tag_values.contains(&v.as_str())) {
                return false;
            }
        }

        true
    }

    /// Build a SQL WHERE clause + params for querying the events table.
    /// Returns (where_clause, params, limit).
    ///
    /// Each list is one parameter, a JSON array: SQLite refuses a chain of about a
    /// thousand ORs, and a Following request names everyone the account follows.
    pub fn to_sql(&self) -> (String, Vec<Value>, Option<usize>) {
        let mut conditions: Vec<String> = Vec::new();
        let mut params = Params::default();

        if let Some(ref ids) = self.ids {
            conditions.push(starts_with_any("id", ids, &mut params));
        }

        if let Some(ref authors) = self.authors {
            conditions.push(starts_with_any("pubkey", authors, &mut params));
        }

        if let Some(ref kinds) = self.kinds {
            conditions.push(is_any("e.kind", kinds, &mut params));
        }

        if let Some(since) = self.since {
            let p = params.add(Value::Integer(since as i64));
            conditions.push(format!("e.created_at >= {p}"));
        }

        if let Some(until) = self.until {
            let p = params.add(Value::Integer(until as i64));
            conditions.push(format!("e.created_at <= {p}"));
        }

        // Generic tag filters
        for (key, values) in &self.generic_tags {
            if !key.starts_with('#') || key.len() < 2 {
                continue;
            }
            let name = params.add(Value::Text(key[1..].to_string()));
            let value = is_any("t.tag_value", values, &mut params);
            conditions.push(format!(
                "EXISTS (SELECT 1 FROM event_tags t WHERE t.event_id = e.id AND t.tag_name = {name} AND {value})"
            ));
        }

        let where_clause = if conditions.is_empty() {
            "1=1".to_string()
        } else {
            conditions.join(" AND ")
        };

        (where_clause, params.0, self.limit)
    }
}

/// The values bound to a query, in the order of their numbers.
#[derive(Default)]
struct Params(Vec<Value>);

impl Params {
    /// Adds a value and returns its placeholder.
    fn add(&mut self, value: Value) -> String {
        self.0.push(value);
        format!("?{}", self.0.len())
    }
}

fn is_any<T: Serialize>(column: &str, values: &[T], params: &mut Params) -> String {
    let p = params.add(Value::Text(serde_json::json!(values).to_string()));
    format!("{column} IN (SELECT value FROM json_each({p}))")
}

/// An id or a pubkey is 64 characters; a shorter value is a prefix. What starts with
/// a prefix lies between it and it followed by a `g`, the letter after the last hex
/// digit, so both kinds are looked up through the column's index. A prefix that begins
/// with another one finds nothing new and is left out, so no event is read twice.
fn starts_with_any(column: &str, values: &[String], params: &mut Params) -> String {
    let (whole, mut prefixes): (Vec<&String>, Vec<&String>) = values.iter().partition(|v| v.len() >= 64);
    prefixes.sort();
    prefixes.dedup_by(|longer, kept| longer.starts_with(kept.as_str()));
    let is_whole = is_any(&format!("e.{column}"), &whole, params);
    if prefixes.is_empty() {
        return is_whole;
    }
    let p = params.add(Value::Text(serde_json::json!(prefixes).to_string()));
    format!(
        "({is_whole} OR e.{column} IN (SELECT x.{column} FROM json_each({p}) p CROSS JOIN events x \
         WHERE x.{column} >= p.value AND x.{column} < p.value || 'g'))"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::relay::db::{create_relay_tables, query_events, store_event};
    use rusqlite::Connection;

    /// More than SQLite takes as one chain of ORs (a depth of 1000).
    const MANY: usize = 5_000;

    fn hex64(n: usize) -> String {
        format!("{n:064x}")
    }

    fn event(id: usize, pubkey: &str, kind: u64, created_at: u64, tags: &[[&str; 2]]) -> Event {
        Event {
            id: hex64(id),
            pubkey: pubkey.to_string(),
            created_at,
            kind,
            tags: tags.iter().map(|t| t.iter().map(|s| s.to_string()).collect()).collect(),
            content: String::new(),
            sig: String::new(),
        }
    }

    fn relay_with(events: &[Event]) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        create_relay_tables(&conn).unwrap();
        for e in events {
            assert!(store_event(&conn, e, &e.id).unwrap(), "{} was not stored", e.id);
        }
        conn
    }

    fn filter(json: serde_json::Value) -> Filter {
        serde_json::from_value(json).unwrap()
    }

    /// The ids the database returns, oldest id first. `raw` holds the id in these tests.
    fn found(conn: &Connection, json: serde_json::Value) -> Vec<String> {
        let mut ids = query_events(conn, &[filter(json)]).unwrap();
        ids.sort();
        ids
    }

    #[test]
    fn a_follow_list_of_thousands_is_answered() {
        let conn = relay_with(&[
            event(1, &hex64(4_999), 1, 100, &[]),
            event(2, &hex64(9_999), 1, 100, &[]),
        ]);
        let authors: Vec<String> = (0..MANY).map(hex64).collect();
        assert_eq!(found(&conn, serde_json::json!({ "authors": authors, "kinds": [1, 1068] })), [hex64(1)]);
    }

    #[test]
    fn every_long_list_is_answered() {
        let author = hex64(7);
        let conn = relay_with(&[
            event(1, &author, 1, 100, &[["e", &hex64(4_999)]]),
            event(9_999, &author, 9_999, 100, &[["e", &hex64(9_999)]]),
        ]);
        let ids: Vec<String> = (0..MANY).map(hex64).collect();
        let kinds: Vec<usize> = (0..MANY).collect();
        let prefixes: Vec<String> = (0..MANY).filter(|n| *n != 9_999 / 16).map(|n| format!("{n:063x}")).collect();
        assert_eq!(found(&conn, serde_json::json!({ "ids": ids })), [hex64(1)]);
        assert_eq!(found(&conn, serde_json::json!({ "kinds": kinds })), [hex64(1)]);
        assert_eq!(found(&conn, serde_json::json!({ "#e": ids })), [hex64(1)]);
        assert_eq!(found(&conn, serde_json::json!({ "ids": prefixes })), [hex64(1)]);
    }

    /// Stored events and live ones must be chosen alike.
    #[test]
    fn the_database_and_the_live_check_agree() {
        let a = format!("ab{}", hex64(1)[2..].to_string());
        let b = format!("ac{}", hex64(2)[2..].to_string());
        let events = [
            event(1, &a, 1, 100, &[["e", "x"], ["p", "y"]]),
            event(2, &b, 1, 200, &[["e", "y"]]),
            event(3, &a, 7, 300, &[["e", "x"], ["t", "100%"]]),
            event(4, &b, 1068, 400, &[["t", "it's \"quoted\" \\ é"]]),
            event(0xf5, &a, 1, 500, &[]),
        ];
        let conn = relay_with(&events);
        let filters = [
            serde_json::json!({}),
            serde_json::json!({ "authors": [a] }),
            serde_json::json!({ "authors": [a, b] }),
            serde_json::json!({ "authors": ["ab"] }),
            serde_json::json!({ "authors": ["ab", b] }),
            serde_json::json!({ "authors": ["a"] }),
            serde_json::json!({ "authors": ["ac", "a", "ab", "ab"] }),
            serde_json::json!({ "authors": [""] }),
            serde_json::json!({ "authors": [] }),
            serde_json::json!({ "authors": ["AB"] }),
            serde_json::json!({ "authors": [a.to_uppercase()] }),
            serde_json::json!({ "authors": ["%"] }),
            serde_json::json!({ "authors": ["a_"] }),
            serde_json::json!({ "authors": [format!("{a}0")] }),
            serde_json::json!({ "ids": [hex64(1), hex64(4), hex64(77)] }),
            serde_json::json!({ "ids": [hex64(0xf5)[..63]] }),
            serde_json::json!({ "ids": [hex64(0xf5)[..62]] }),
            serde_json::json!({ "ids": [] }),
            serde_json::json!({ "kinds": [1] }),
            serde_json::json!({ "kinds": [7, 1068, 30023] }),
            serde_json::json!({ "kinds": [] }),
            serde_json::json!({ "kinds": [u64::MAX, 7] }),
            serde_json::json!({ "#e": ["x"] }),
            serde_json::json!({ "#e": ["x", "y"] }),
            serde_json::json!({ "#e": [] }),
            serde_json::json!({ "#p": ["x"] }),
            serde_json::json!({ "#t": ["100%"] }),
            serde_json::json!({ "#t": ["it's \"quoted\" \\ é"] }),
            serde_json::json!({ "#e": ["x"], "#p": ["y"] }),
            serde_json::json!({ "since": 200, "until": 400 }),
            serde_json::json!({ "authors": [a], "kinds": [1], "#e": ["x"], "since": 50, "until": 150 }),
        ];
        for json in filters {
            let f = filter(json.clone());
            let mut live: Vec<String> = events.iter().filter(|e| f.matches(e)).map(|e| e.id.clone()).collect();
            live.sort();
            let stored = query_events(&conn, &[f]).map(|mut ids| { ids.sort(); ids });
            assert_eq!(stored, Ok(live), "{json}");
        }
    }

    #[test]
    fn prefixes_that_overlap_are_looked_up_once() {
        let looked_up = |authors: &[&str]| {
            let (_, params, _) = filter(serde_json::json!({ "authors": authors })).to_sql();
            match params.last() {
                Some(Value::Text(list)) => list.clone(),
                other => panic!("not a list: {other:?}"),
            }
        };
        assert_eq!(looked_up(&["ab1", "b", "ab", "ab", "ac", "ab12", "b0"]), r#"["ab","ac","b"]"#);
        assert_eq!(looked_up(&["a", "", "f0", ""]), r#"[""]"#);
    }

    #[test]
    fn the_newest_come_first_up_to_the_limit() {
        let events: Vec<Event> = (0..10).map(|n| event(n, &hex64(n), 1, 100 + n as u64, &[])).collect();
        let conn = relay_with(&events);
        let authors: Vec<String> = (0..MANY).map(hex64).collect();
        let f = filter(serde_json::json!({ "authors": authors, "limit": 3 }));
        assert_eq!(query_events(&conn, &[f]).unwrap(), [hex64(9), hex64(8), hex64(7)]);
    }
}
