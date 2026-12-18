import { useState, useRef } from "react";
import { NDKEvent } from "@nostr-dev-kit/ndk";
import { publishReply } from "../../lib/nostr";
import { useCanSign } from "../../stores/user";
import { uploadImage, uploadBytes, uploadProblem } from "../../lib/upload";
import { currentAccount } from "../../lib/currentAccount";
import { useAutoResize } from "../../hooks/useAutoResize";
import { useReplyCount } from "../../hooks/useReplyCount";
import { EmojiPicker } from "../shared/EmojiPicker";
import { open } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import { Button } from "../shared/Button";
import { Check } from "lucide-react";
import { explainPublishError } from "../../lib/publishErrors";
import { useUnsentText } from "../../hooks/useUnsentText";
import { replySource, useAssistantSource } from "../assistant/source";
import { useAssistantBox } from "../assistant/useAssistantBox";
import { AssistantPanel, AskVegaButton } from "../assistant/AssistantPanel";
import { useMentions } from "../../hooks/useMentions";
import { MentionList, MentionedPeople } from "../shared/MentionList";

interface InlineReplyBoxProps {
  event: NDKEvent;
  name: string;
  rootEvent?: { id: string; pubkey: string };
}

export function InlineReplyBox({ event, name, rootEvent }: InlineReplyBoxProps) {
  const canSign = useCanSign();
  const [replyText, setReplyText] = useState("");
  const [attachments, setAttachments] = useState<string[]>([]);
  // A reply under a note in a list (a profile, a search, a hashtag) is lost when the view goes, so it holds
  // `vega --compose` back as the thread's boxes do (src/lib/unsentText.ts).
  useUnsentText(replyText.trim().length > 0 || attachments.length > 0, "reply");
  const [replying, setReplying] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [replySent, setReplySent] = useState(false);
  const [showReplyEmoji, setShowReplyEmoji] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const autoResize = useAutoResize(2, 8);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const [, adjustReplyCount] = useReplyCount(event.id);
  const mentions = useMentions({ textareaRef: replyRef, text: replyText, setText: setReplyText });
  // `@vega` asks about the note being answered (on a profile, with that profile's notes).
  const assistant = useAssistantBox({
    text: replyText,
    source: replySource(useAssistantSource(), event),
    onUse: (draft) => { setReplyText(draft); replyRef.current?.focus(); },
  });

  if (!canSign) return null;

  const insertAtCursor = (str: string) => {
    const ta = replyRef.current;
    if (ta) {
      const start = ta.selectionStart ?? replyText.length;
      const end = ta.selectionEnd ?? replyText.length;
      setReplyText(replyText.slice(0, start) + str + replyText.slice(end));
      setTimeout(() => { ta.selectionStart = ta.selectionEnd = start + str.length; ta.focus(); }, 0);
    } else {
      setReplyText((t) => t + str);
    }
  };

  const addAttachment = (url: string) => {
    setAttachments((prev) => [...prev, url]);
  };

  const removeAttachment = (index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  };

  const handleImageUpload = async (file: File) => {
    if (file.type === "image/svg+xml") {
      setUploadError("SVG files are not supported — please use PNG or JPG.");
      return;
    }
    setUploading(true);
    setUploadError(null);
    try {
      const url = await uploadImage(file);
      addAttachment(url);
    } catch (err) {
      setUploadError(uploadProblem(err));
    } finally {
      setUploading(false);
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const fileFromFiles = Array.from(e.clipboardData.files).find((f) => f.type.startsWith("image/"));
    if (fileFromFiles) {
      e.preventDefault();
      handleImageUpload(fileFromFiles);
      return;
    }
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
    const pastedText = e.clipboardData.getData("text/plain");
    if (pastedText && /\.(jpg|jpeg|png|gif|webp|svg|mp4|webm|mov)$/i.test(pastedText.trim()) && /^(\/|[A-Z]:\\)/.test(pastedText.trim())) {
      e.preventDefault();
      setUploading(true);
      setUploadError(null);
      try {
        const account = currentAccount();
        const bytes = await readFile(pastedText.trim());
        const fileName = pastedText.trim().split(/[\\/]/).pop() || "file";
        const ext = fileName.split(".").pop()?.toLowerCase() || "";
        const mimeMap: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };
        const url = await uploadBytes(new Uint8Array(bytes), fileName, mimeMap[ext] || "application/octet-stream", account);
        addAttachment(url);
      } catch (err) {
        setUploadError(uploadProblem(err));
      } finally {
        setUploading(false);
      }
    }
  };

  const handleFilePicker = async () => {
    const account = currentAccount(); // before the picker: another one can be signed in when it closes
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: "Media", extensions: ["jpg", "jpeg", "png", "gif", "webp", "svg", "mp4", "webm", "mov"] }],
      });
      if (!selected) return;
      setUploading(true);
      setUploadError(null);
      const bytes = await readFile(selected);
      const fileName = selected.split(/[\\/]/).pop() || "file";
      const ext = fileName.split(".").pop()?.toLowerCase() || "";
      const mimeMap: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
      const url = await uploadBytes(new Uint8Array(bytes), fileName, mimeMap[ext] || "application/octet-stream", account);
      addAttachment(url);
    } catch (err) {
      setUploadError(uploadProblem(err));
    } finally {
      setUploading(false);
    }
  };

  const handleReplySubmit = async () => {
    // A question for Vega is never a reply. The publish path refuses it too (`publishToNetwork`).
    if (assistant.active) return void assistant.ask();
    if ((!replyText.trim() && attachments.length === 0) || replying) return;
    setReplying(true);
    setReplyError(null);
    try {
      // Build final content: text + attachment URLs on separate lines
      const parts = [replyText.trim(), ...attachments].filter(Boolean);
      const content = parts.join("\n");

      await publishReply(content, { id: event.id, pubkey: event.pubkey }, rootEvent);
      setReplyText("");
      // Clear the inline height autoResize set, or the box stays as tall as the reply just sent.
      if (replyRef.current) replyRef.current.style.height = "";
      setAttachments([]);
      setReplySent(true);
      adjustReplyCount(1);
      setTimeout(() => { setReplySent(false); }, 1500);
    } catch (err) {
      setReplyError(explainPublishError(err, "Your reply is still here."));
    } finally {
      setReplying(false);
    }
  };

  const handleReplyKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentions.onKeyDown(e)) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) handleReplySubmit();
    if (e.key === "Escape") {
      // Parent controls visibility — just blur
      replyRef.current?.blur();
    }
  };

  return (
    <div className="mt-2 border-l-2 border-border pl-3">
      <textarea
        ref={replyRef}
        {...mentions.textareaProps}
        value={replyText}
        onChange={(e) => { setReplyText(e.target.value); autoResize(e); }}
        onKeyDown={handleReplyKeyDown}
        onPaste={handlePaste}
        placeholder={`Reply to ${name}…`}
        rows={2}
        className="w-full bg-transparent text-text text-body placeholder:text-text-dim resize-none focus:outline-none leading-relaxed"
        autoFocus
      />

      {mentions.list && <MentionList {...mentions.list} />}
      <MentionedPeople text={replyText} />

      {/* Attachment thumbnails */}
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-1">
          {attachments.map((url, i) => (
            <div key={i} className="relative group">
              {/\.(mp4|webm|mov|ogg|m4v)(\?|$)/i.test(url) ? (
                <div className="h-12 w-16 rounded-sm border border-border bg-bg-raised flex items-center justify-center text-text-dim text-micro">
                  video
                </div>
              ) : (
                <img
                  src={url}
                  alt="Attachment preview"
                  className="h-12 w-auto rounded-sm border border-border object-cover"
                  onError={(e) => { (e.target as HTMLImageElement).className = "h-12 w-16 rounded-sm border border-border bg-bg-raised"; }}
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

      {(assistant.active || assistant.panel.answer.status !== "idle") && <AssistantPanel {...assistant.panel} />}
      {replyError && <p className="text-danger text-caption mb-1">{replyError}</p>}
      {uploadError && <p className="text-danger text-caption mb-1">{uploadError}</p>}
      <div className="flex items-center justify-end gap-2 mt-1">
        {uploading && (
          <span className="inline-flex items-center gap-1 text-text-dim text-caption">
            <span className="w-3 h-3 border border-accent border-t-transparent rounded-full animate-spin" />
            uploading…
          </span>
        )}
        <button
          onClick={handleFilePicker}
          disabled={uploading}
          title="Attach image or video"
          aria-label="Attach image or video"
          className="text-text-dim hover:text-text text-[16px] transition-colors disabled:opacity-30"
        >
          +
        </button>
        <div className="relative">
          <button
            onClick={() => setShowReplyEmoji((v) => !v)}
            title="Insert emoji"
            aria-label="Insert emoji"
            className="text-text-dim hover:text-text text-[16px] transition-colors"
          >
            ☺
          </button>
          {showReplyEmoji && (
            <EmojiPicker
              onSelect={(emoji) => insertAtCursor(emoji)}
              onClose={() => setShowReplyEmoji(false)}
            />
          )}
        </div>
        <span className="text-text-dim text-caption">Ctrl+Enter</span>
        {assistant.active ? (
          <AskVegaButton size="sm" onClick={() => void assistant.ask()} busy={assistant.running} />
        ) : (
          <Button variant="primary" size="sm" onClick={handleReplySubmit} disabled={!replying && ((!replyText.trim() && attachments.length === 0) || uploading)} busy={replying}>
            {replySent && <Check />}{replySent ? "Replied" : replying ? "Posting…" : "Reply"}
          </Button>
        )}
      </div>
    </div>
  );
}
