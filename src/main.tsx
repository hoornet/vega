import "./lib/tauri-dev-mock"; // must be first — mocks Tauri invoke() in browser dev mode
import "./lib/cacheVersion"; // brings what earlier versions stored up to date, before anything reads it

// The rest of the app, the stores among it, is loaded only after the line
// above has run. A static import would not do: a bundler hoists the chunks a
// module imports ahead of the module's own code, and in the built app the
// account store read storage before the step above had run. A dynamic import
// is evaluated only when it is asked for.
void import("./bootstrap");
