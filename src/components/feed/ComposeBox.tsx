import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { afterPointerRelease } from "../../lib/pointer";
import { markSaidHello } from "../../stores/firstRun";
import { publishNote, publishPoll } from "../../lib/nostr";
import { uploadImage, uploadBytes, uploadProblem } from "../../lib/upload";
import { currentAccount } from "../../lib/currentAccount";
import { PollCompose } from "../poll/PollCompose";
import { useAutoResize } from "../../hooks/useAutoResize";
import { useUserStore, useCanSign } from "../../stores/user";
import { useFeedStore } from "../../stores/feed";
import { AvatarInitial } from "../shared/AvatarInitial";
import { open } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import { EmojiPicker } from "../shared/EmojiPicker";
import { Button } from "../shared/Button";
import { explainPublishError } from "../../lib/publishErrors";
import { useToastStore } from "../../stores/toast";
import { useUIStore } from "../../stores/ui";
import { MODAL_SELECTOR } from "../../lib/escapeKey";
import { useAssistantSource } from "../assistant/source";
import { useAssistantBox } from "../assistant/useAssistantBox";
import { AssistantPanel, AskVegaButton } from "../assistant/AssistantPanel";
import { useMentions } from "../../hooks/useMentions";
import { MentionList, MentionedPeople } from "../shared/MentionList";

const COMPOSE_DRAFT_KEY = "wrystr_compose_draft";

interface ComposeBoxProps {
  onPublished?: () => void;
  onNoteInjected?: (event: import("@nostr-dev-kit/ndk").NDKEvent) => void;
  /**
   * Whether the list on screen will fail to show the new note: Trending is
   * ranked, not newest first, and a tab's filters can hide it. The box used
   * to empty and nothing else changed, so say that it was posted and offer
   * to open it. A function is asked about the note that was posted.
   */
  confirmPosted?: boolean | ((event: import("@nostr-dev-kit/ndk").NDKEvent) => boolean);
}

export function ComposeBox({ onPublished, onNoteInjected, confirmPosted = false }: ComposeBoxProps) {
  const canSign = useCanSign();
  const [text, setText] = useState(() => {
    try { return localStorage.getItem(COMPOSE_DRAFT_KEY) || ""; }
    catch { return ""; }
  });
  const [attachments, setAttachments] = useState<string[]>([]);
  const [publishing, setPublishing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showEmoji, setShowEmoji] = useState(false);
  const [isPoll, setIsPoll] = useState(false);
  const [pollOptions, setPollOptions] = useState<string[]>(["", ""]);
  const [focused, setFocused] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const autoResize = useAutoResize(3, 12);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // `@vega` at the start asks the assistant about the feed instead of posting.
  const assistant = useAssistantBox({
    text,
    source: useAssistantSource(),
    onUse: (draft) => { setText(draft); textareaRef.current?.focus(); },
  });
  // `@` and a few letters suggest people to mention.
  const mentions = useMentions({ textareaRef, text, setText });
  // "Write a note" from an empty view: the box opens and takes the keyboard.
  const composeRequest = useUIStore((s) => s.composeRequest);
  // The box grows when it has focus, so focus is all it takes. Only a request
  // made while this box exists counts: one from before it mounted is not for it.
  const seenRequest = useRef(composeRequest);
  useEffect(() => {
    if (composeRequest === seenRequest.current) return;
    seenRequest.current = composeRequest;
    // This box takes it, so a box mounted later does not take it a second time.
    useUIStore.getState().takePendingCompose();
    textareaRef.current?.focus();
  }, [composeRequest]);
  // Except a request from outside Vega (`vega --compose`), which waits for the box for a while:
  // on a cold start the box mounts only once the session is restored.
  // A dialog that opened meanwhile keeps the keyboard, and the request is dropped.
  useEffect(() => {
    if (useUIStore.getState().takePendingCompose() && !document.querySelector(MODAL_SELECTOR)) textareaRef.current?.focus();
  }, []);

  // Collapse the compose box to a single line when it's idle (empty + not
  // focused), expand to full height + toolbar on focus or when there's
  // content. Keeps the feed header compact (issue #6).
  const expanded = focused || text.trim().length > 0 || attachments.length > 0 || isPoll;

  // When the box collapses or is emptied, clear the inline height useAutoResize
  // set so the rows attribute governs the height again. Posting empties the box
  // and keeps the focus in it, so it stays expanded: the collapse alone left it
  // as tall as the note just posted. A layout effect, so the old height is never painted.
  useLayoutEffect(() => {
    if ((!expanded || text === "") && textareaRef.current) {
      textareaRef.current.style.height = "";
    }
  }, [expanded, text]);

  const { profile } = useUserStore();
  const avatar = typeof profile?.picture === "string" ? profile.picture : undefined;

  // Auto-save draft with debounce. A question for Vega is not a draft: the last note kept stays kept.
  const askingVega = assistant.active;
  useEffect(() => {
    if (askingVega) return;
    const t = setTimeout(() => {
      if (text.trim()) {
        localStorage.setItem(COMPOSE_DRAFT_KEY, text);
      } else {
        localStorage.removeItem(COMPOSE_DRAFT_KEY);
      }
    }, 1000);
    return () => clearTimeout(t);
  }, [text, askingVega]);

  if (!canSign) return null;

  const charCount = text.length;
  const warnLimit = charCount > 3500;
  const overLimit = charCount > 4000;
  const pollValid = !isPoll || pollOptions.filter((o) => o.trim()).length >= 2;
  const canPost = (text.trim().length > 0 || attachments.length > 0) && !publishing && !uploading && pollValid;

  // Insert text at the current cursor position in the textarea
  const insertAtCursor = (str: string) => {
    const ta = textareaRef.current;
    if (ta) {
      const start = ta.selectionStart ?? text.length;
      const end = ta.selectionEnd ?? text.length;
      const next = text.slice(0, start) + str + text.slice(end);
      setText(next);
      setTimeout(() => {
        ta.selectionStart = ta.selectionEnd = start + str.length;
        ta.focus();
      }, 0);
    } else {
      setText((t) => t + str);
    }
  };

  // Add uploaded URL to attachments instead of inserting into text
  const addAttachment = (url: string) => {
    setAttachments((prev) => [...prev, url]);
  };

  const removeAttachment = (index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  };

  // Upload a web File object (from clipboard/drag-drop)
  const handleImageUpload = async (file: File) => {
    setUploading(true);
    setError(null);
    try {
      const url = await uploadImage(file);
      addAttachment(url);
    } catch (err) {
      setError(uploadProblem(err));
    } finally {
      setUploading(false);
    }
  };

  // Upload a file by path using TS upload with NIP-98 auth
  const handleNativeUpload = async (filePath: string, account: string | null) => {
    setUploading(true);
    setError(null);
    try {
      const bytes = await readFile(filePath);
      const fileName = filePath.split(/[\\/]/).pop() || "file";
      const ext = fileName.split(".").pop()?.toLowerCase() || "";
      if (ext === "svg") {
        setError("SVG files are not supported — please use PNG or JPG.");
        setUploading(false);
        return;
      }
      const mimeMap: Record<string, string> = {
        jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
        webp: "image/webp", mp4: "video/mp4", webm: "video/webm",
        mov: "video/quicktime", ogg: "video/ogg", m4v: "video/mp4",
      };
      const mimeType = mimeMap[ext] || "application/octet-stream";
      const url = await uploadBytes(new Uint8Array(bytes), fileName, mimeType, account);
      addAttachment(url);
    } catch (err) {
      setError(uploadProblem(err));
    } finally {
      setUploading(false);
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    // Try clipboardData.files first (works on Windows, some Linux DEs)
    const fileFromFiles = Array.from(e.clipboardData.files).find((f) => f.type.startsWith("image/"));
    if (fileFromFiles) {
      e.preventDefault();
      handleImageUpload(fileFromFiles);
      return;
    }

    // Try clipboardData.items (needed for Linux/Wayland screenshot paste)
    const items = Array.from(e.clipboardData.items ?? []);
    const imageItem = items.find((item) => item.type.startsWith("image/"));
    if (imageItem) {
      const file = imageItem.getAsFile();
      if (file) {
        e.preventDefault();
        handleImageUpload(file);
        return;
      }
    }

    // If pasted text looks like a local file path to a media file, upload it directly
    const pastedText = e.clipboardData.getData("text/plain");
    if (pastedText && /\.(jpg|jpeg|png|gif|webp|svg|mp4|webm|mov)$/i.test(pastedText.trim()) && /^(\/|[A-Z]:\\)/.test(pastedText.trim())) {
      e.preventDefault();
      handleNativeUpload(pastedText.trim(), currentAccount());
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLTextAreaElement>) => {
    const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith("image/"));
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    handleImageUpload(file);
  };

  const handleDragOver = (e: React.DragEvent<HTMLTextAreaElement>) => {
    if (Array.from(e.dataTransfer.types).includes("Files")) {
      e.preventDefault();
    }
  };

  const handleFilePicker = async () => {
    const account = currentAccount(); // before the picker: another one can be signed in when it closes
    try {
      const selected = await open({
        multiple: false,
        filters: [
          { name: "Media", extensions: ["jpg", "jpeg", "png", "gif", "webp", "mp4", "webm", "mov", "ogg", "m4v"] },
        ],
      });
      if (!selected) return;
      const path = typeof selected === "string" ? selected : selected;
      handleNativeUpload(path, account);
    } catch (err) {
      setError(`File picker failed: ${err}`);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentions.onKeyDown(e)) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (assistant.active) void assistant.ask();
      else if (canPost) handlePublish();
    }
  };

  const handlePublish = async () => {
    if (!canPost) return;
    // A question for Vega is never a note. The publish path refuses it too (`publishToNetwork`).
    if (assistant.active) return void assistant.ask();
    setPublishing(true);
    setError(null);
    try {
      let event;
      if (isPoll) {
        const validOptions = pollOptions.map((o) => o.trim()).filter(Boolean);
        event = await publishPoll(text.trim(), validOptions);
      } else {
        // Build final content: text + attachment URLs on separate lines
        const parts = [text.trim(), ...attachments].filter(Boolean);
        const content = parts.join("\n");
        event = await publishNote(content);
      }
      // The first-run card's "Say hello" is done with any note posted from here.
      markSaidHello(event.pubkey);
      // Inject into feed immediately so the user sees their post
      if (onNoteInjected) {
        onNoteInjected(event);
      } else {
        const { notes } = useFeedStore.getState();
        useFeedStore.setState({
          notes: [event, ...notes],
        });
      }
      setText("");
      setAttachments([]);
      setIsPoll(false);
      setPollOptions(["", ""]);
      localStorage.removeItem(COMPOSE_DRAFT_KEY);
      textareaRef.current?.focus();
      if (typeof confirmPosted === "function" ? confirmPosted(event) : confirmPosted) {
        useToastStore.getState().addToast("Posted.", "success", { key: `posted:${event.id}`, action: { label: "View", run: () => useUIStore.getState().openThread(event) } });
      }
      onPublished?.();
    } catch (err) {
      setError(explainPublishError(err, "Your note is still here."));
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="border-b border-border-subtle">
      <div className="content-column-block px-4 py-3 flex gap-3">
        {/* Avatar */}
        <div className="shrink-0">
          {avatar ? (
            <img
              src={avatar}
              alt="Your avatar"
              className="w-9 h-9 rounded-full object-cover bg-bg-raised"
              onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
            />
          ) : (
            <div className="w-9 h-9 rounded-full bg-bg-raised border border-border flex items-center justify-center text-text-dim text-xs">
              <AvatarInitial profile={profile} />
            </div>
          )}
        </div>

        {/* Input area */}
        <div
          ref={box}
          className="flex-1 min-w-0"
          onFocus={() => setFocused(true)}
          onBlur={(e) => {
            // Keep expanded while focus moves to a child control (emoji,
            // attach, poll, post); only collapse when focus truly leaves, and
            // not under a pressed pointer: the collapse moves everything
            // below the box, and the click being made would land elsewhere.
            if (!e.currentTarget.contains(e.relatedTarget as Node)) afterPointerRelease(() => { if (!box.current?.contains(document.activeElement)) setFocused(false); });
          }}
        >
          <textarea
            ref={textareaRef}
            data-compose
            {...mentions.textareaProps}
            value={text}
            onChange={(e) => { setText(e.target.value); autoResize(e); }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            placeholder="What's on your mind?"
            rows={expanded ? 3 : 1}
            className="w-full bg-transparent text-text text-body placeholder:text-text-dim resize-none focus:outline-none leading-relaxed"
          />

          {mentions.list && <MentionList {...mentions.list} />}
          <MentionedPeople text={text} />

          {/* Attachment thumbnails */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 mb-2">
              {attachments.map((url, i) => (
                <div key={i} className="relative group">
                  {/\.(mp4|webm|mov|ogg|m4v)(\?|$)/i.test(url) ? (
                    <div className="h-16 w-20 rounded-sm border border-border bg-bg-raised flex items-center justify-center text-text-dim text-caption">
                      video
                    </div>
                  ) : (
                    <img
                      src={url}
                      alt="Attachment preview"
                      className="h-16 w-auto rounded-sm border border-border object-cover"
                      onError={(e) => { (e.target as HTMLImageElement).className = "h-16 w-20 rounded-sm border border-border bg-bg-raised"; }}
                    />
                  )}
                  <button
                    onClick={() => removeAttachment(i)}
                    className="absolute -top-1.5 -right-1.5 w-4 h-4 bg-danger text-danger-text text-[10px] rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                    title="Remove"
                    aria-label="Remove attachment"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Poll option inputs */}
          {isPoll && (
            <PollCompose options={pollOptions} onChange={setPollOptions} />
          )}

          {error && (
            <p className="text-danger text-caption mb-2">{error}</p>
          )}

          {(assistant.active || assistant.panel.answer.status !== "idle") && <AssistantPanel {...assistant.panel} />}

          {expanded && (
          <div className="flex flex-wrap items-center justify-between gap-y-1 mt-1">
            <span className={`text-caption ${overLimit ? "text-danger" : warnLimit ? "text-warning" : "text-text-dim"}`}>
              {uploading ? (
                <span className="inline-flex items-center gap-1">
                  <span className="w-3 h-3 border border-accent border-t-transparent rounded-full animate-spin" />
                  uploading…
                </span>
              ) : charCount > 3000 ? `${charCount}` : ""}
              {!uploading && charCount > 0 && !assistant.active && localStorage.getItem(COMPOSE_DRAFT_KEY) && (
                <span className="ml-1 text-text-dim">(draft)</span>
              )}
            </span>
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative">
                <button
                  onClick={() => setShowEmoji((v) => !v)}
                  title="Insert emoji"
                  aria-label="Insert emoji"
                  className="text-text-dim hover:text-text text-[16px] transition-colors"
                >
                  ☺
                </button>
                {showEmoji && (
                  <EmojiPicker
                    onSelect={(emoji) => insertAtCursor(emoji)}
                    onClose={() => setShowEmoji(false)}
                  />
                )}
              </div>
              <button
                onClick={handleFilePicker}
                disabled={uploading || isPoll}
                title="Attach image or video"
                aria-label="Attach image or video"
                className="text-text-dim hover:text-text text-[16px] transition-colors disabled:opacity-30"
              >
                +
              </button>
              <button
                onClick={() => setIsPoll((v) => !v)}
                title={isPoll ? "Cancel poll" : "Create poll"}
                aria-label={isPoll ? "Cancel poll" : "Create poll"}
                className={`text-[16px] transition-colors ${isPoll ? "text-accent" : "text-text-dim hover:text-text"}`}
              >
                &#9634;&#9634;
              </button>
              {assistant.active ? (
                <AskVegaButton onClick={() => void assistant.ask()} busy={assistant.running} />
              ) : (
                <Button variant="primary" onClick={handlePublish} disabled={!canPost && !publishing} busy={publishing}>
                  {publishing ? "Posting…" : isPoll ? "Post poll" : "Post"}
                </Button>
              )}
            </div>
          </div>
          )}
        </div>
      </div>
    </div>
  );
}
