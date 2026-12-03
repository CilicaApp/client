/**
 * The bottom of Cilica's panel: quick actions for the text you selected, the messages waiting
 * their turn, and the composer with its tools.
 *
 * `+` brings in something from outside Cilica (an image, a text file, a screenshot of a window).
 * `@` points at something already in it (a note, a person, a category, this transcript). The mic
 * dictates through your transcription model. The two pills say how much Cilica may do in this
 * conversation and which model answers (shown only when more than one is set up).
 */
import {
  AtSign,
  File as FileIcon,
  Image as ImageIcon,
  ImageOff,
  Laptop,
  Lock,
  type LucideIcon,
  Mic,
  Monitor,
  Plus,
  Settings2,
  ShieldCheck,
  TextQuote,
  X,
  Zap,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
  useMemo,
  useRef,
  useState,
} from "react";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { isMac, THIS_DEVICE } from "@/app/platform";
import { openSettings } from "@/app/router";
import { useReadsImageText } from "@/features/note/images/imageText";
import { saveImageFile } from "@/features/note/images/saver";
import { useCategories, useNote, useNotes } from "@/features/notes/hooks";
import { usePeople } from "@/features/people/hooks";
import { useSettings, useUpdateSettings } from "@/features/settings/hooks";
import { providerName } from "@/features/settings/speech";
import { useSttModels } from "@/features/settings/system";
import { api, errorMessage, isTauri } from "@/ipc/client";
import type { AiModelStatus, Hands, Settings, ViewContext } from "@/ipc/types";
import { toast } from "@/lib/toast";
import {
  Composer,
  ComposerChip,
  ComposerMark,
  ComposerPill,
  GhostChip,
  Icon,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuItemBody,
  MenuLabel,
  MenuNote,
  MenuSeparator,
  MenuTrigger,
  swatchColor,
} from "@/ui";
import { type DictationState, useAiModels, useDictation, useUnseenImages } from "./hooks";
import { MENTION_ICONS, type MentionOption, mentionAt, mentionOptions } from "./mentions";
import { type Attachment, useAssistantStore } from "./store";

/** What you can ask about the selected text with one press. */
const SELECTION_ACTIONS = ["Tighten this", "Explain this", "Turn into action items"] as const;

/** Text files Cilica can read as they are. Larger ones are cut to this many characters. */
const TEXT_FILE_TYPES = ".txt,.md,.markdown,.csv,.tsv,.json,.log,.yaml,.yml,.xml,.html,text/*";
const MAX_FILE_CHARS = 60_000;

const HANDS: { value: Hands; icon: LucideIcon; label: string; hint: string }[] = [
  { value: "read_only", icon: Lock, label: "Read only", hint: "Never changes notes" },
  { value: "ask_first", icon: ShieldCheck, label: "Ask first", hint: "Diff cards" },
  { value: "apply_edits", icon: Zap, label: "Apply edits", hint: "Versioned, with Undo" },
];

export function ComposerDock({
  composerRef,
  context,
  quote,
  ready,
  checking,
  working,
  threadId,
  fired,
  onSend,
  onStop,
}: {
  composerRef: RefObject<HTMLTextAreaElement | null>;
  context: ViewContext;
  /** The text selected in the note, unless you took it off the next message. */
  quote: string | null;
  /** A model is set up and can answer. */
  ready: boolean;
  /** Still finding out whether one is. */
  checking: boolean;
  /** Cilica is working in the conversation on screen. */
  working: boolean;
  threadId: string | null;
  fired: number;
  /** `typed`: the words came from the field, so the bubble flies up from where they were. */
  onSend: (text: string, typed: boolean) => void;
  onStop: () => void;
}) {
  const reduced = useReducedMotion() ?? false;
  const draft = useAssistantStore((s) => s.draft);
  const setDraft = useAssistantStore((s) => s.setDraft);
  const mentions = useAssistantStore((s) => s.mentions);
  const attachments = useAssistantStore((s) => s.attachments);
  const queue = useAssistantStore((s) => (threadId ? s.queues[threadId] : undefined)) ?? [];
  const store = useAssistantStore.getState;
  const { data: settings } = useSettings();
  const unseenImagesModel = useUnseenImages(context.note_id ?? null);
  const readsImageText = useReadsImageText();
  const disabled = !ready && !checking;

  const dictation = useDictation((text) => {
    const current = store().draft.trimEnd();
    setDraft(current ? `${current} ${text}` : text);
    composerRef.current?.focus();
  });

  // ── @: the menu follows the caret; the field keeps focus ──
  const [caret, setCaret] = useState(0);
  /** Opened from the @ button, with nothing typed. */
  const [browsing, setBrowsing] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const typedMention = mentionAt(draft, caret);
  const options = useMentionOptions(
    typedMention?.query ?? "",
    context,
    typedMention !== null || browsing,
  );
  const menuOpen = options.length > 0;
  const active = Math.min(highlight, Math.max(0, options.length - 1));

  const pickMention = (option: MentionOption) => {
    store().addMention(option.mention);
    if (typedMention) {
      // The typed "@query" becomes the chip.
      setDraft(draft.slice(0, typedMention.start) + draft.slice(caret));
      setCaret(typedMention.start);
    }
    setBrowsing(false);
    setHighlight(0);
    composerRef.current?.focus();
  };

  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!menuOpen) return false;
    const move = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (move) {
      event.preventDefault();
      setHighlight((active + move + options.length) % options.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      const option = options[active];
      if (option) pickMention(option);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setBrowsing(false);
      // Step the caret's "@" out of reach so the menu stays closed until you type again.
      setCaret(0);
      return true;
    }
    return false;
  };

  // ── +: things from outside ──
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const attachImages = async (files: File[]) => {
    for (const file of files) {
      try {
        const saved = await saveImageFile(file);
        store().addAttachment({
          kind: "image",
          key: crypto.randomUUID(),
          name: file.name || "Image",
          path: saved.path,
        });
      } catch (error) {
        toast.error("The image was not attached", { description: errorMessage(error) });
      }
    }
  };
  const attachFiles = async (files: File[]) => {
    for (const file of files) {
      try {
        const text = (await file.text()).slice(0, MAX_FILE_CHARS);
        // A file that is not text reads as noise full of NUL bytes.
        if (text.includes("\u0000")) throw new Error("Cilica can read text files only.");
        store().addAttachment({ kind: "file", key: crypto.randomUUID(), name: file.name, text });
      } catch (error) {
        toast.error(`“${file.name}” was not attached`, { description: errorMessage(error) });
      }
    }
  };
  const attachScreenshot = async () => {
    try {
      const saved = await api.captureWindow();
      if (!saved) return;
      const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      store().addAttachment({
        kind: "image",
        key: crypto.randomUUID(),
        name: `Screenshot ${time}`,
        path: saved.path,
      });
    } catch (error) {
      toast.error("The screenshot was not taken", { description: errorMessage(error) });
    }
  };
  const onPaste = (event: ClipboardEvent) => {
    const images = Array.from(event.clipboardData.files).filter((f) => f.type.startsWith("image/"));
    if (images.length === 0) return;
    event.preventDefault();
    void attachImages(images);
  };

  const hasChips = Boolean(quote) || mentions.length > 0 || attachments.length > 0;
  const placeholder = disabled
    ? "Set up Cilica in Settings first"
    : dictation.state !== "idle"
      ? ""
      : working
        ? "Add a follow-up. It sends when Cilica finishes"
        : "Ask, or tell Cilica what to do";

  return (
    <div className="nt-assistant-dock" onPasteCapture={onPaste}>
      <AnimatePresence initial={false}>
        {quote && !disabled && (
          <div className="nt-dock-row" key="selection">
            {SELECTION_ACTIONS.map((action, i) => (
              <motion.span
                key={action}
                initial={{ opacity: 0, y: reduced ? 0 : 8, scale: reduced ? 1 : 0.96 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  scale: 1,
                  transition: reduced ? reducedTransition : { ...springs.bouncy, delay: i * 0.03 },
                }}
                exit={{ opacity: 0, transition: tweens.exit }}
              >
                <GhostChip onClick={() => onSend(action, false)}>{action}</GhostChip>
              </motion.span>
            ))}
          </div>
        )}
      </AnimatePresence>
      {queue.length > 0 && threadId && (
        <div className="nt-dock-row">
          <AnimatePresence initial={false}>
            {queue.map((text, i) => (
              <motion.div
                // biome-ignore lint/suspicious/noArrayIndexKey: a queue's order is its identity
                key={`${i}:${text}`}
                className="nt-queued"
                initial={{ opacity: 0, y: reduced ? 0 : 10 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: reduced ? reducedTransition : springs.bouncy,
                }}
                exit={{ opacity: 0, transition: tweens.exit }}
              >
                <em>Next</em>
                <span>{text}</span>
                <button
                  type="button"
                  aria-label="Remove from the queue"
                  onClick={() => store().unqueue(threadId, i)}
                >
                  <Icon icon={X} size="sm" />
                </button>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      )}
      <div className="nt-composer-anchor">
        {menuOpen && (
          <MentionMenu
            options={options}
            active={active}
            note={
              browsing && !typedMention ? "Point Cilica at something already in your notes." : null
            }
            onHighlight={setHighlight}
            onPick={pickMention}
          />
        )}
        <Composer
          ref={composerRef}
          value={draft}
          onChange={(value) => {
            setDraft(value);
            setCaret(composerRef.current?.selectionStart ?? value.length);
            setBrowsing(false);
            setHighlight(0);
          }}
          onKey={onKey}
          onSubmit={() => onSend(draft, true)}
          onStop={onStop}
          working={working}
          disabled={disabled}
          fired={fired}
          placeholder={placeholder}
          chips={
            hasChips && (
              <>
                {quote && (
                  <ComposerChip
                    icon={TextQuote}
                    tone="quote"
                    onRemove={() => store().dropSelection(quote)}
                  >
                    {quote}
                  </ComposerChip>
                )}
                {mentions.map((mention, i) => (
                  <ComposerChip
                    key={`${mention.kind}:${mention.id ?? mention.label}`}
                    icon={MENTION_ICONS[mention.kind]}
                    onRemove={() => store().removeMention(i)}
                  >
                    {mention.label}
                  </ComposerChip>
                ))}
                {attachments.map((attachment) => (
                  <ComposerChip
                    key={attachment.key}
                    icon={attachmentIcon(attachment)}
                    onRemove={() => store().removeAttachment(attachment.key)}
                  >
                    {attachment.name}
                  </ComposerChip>
                ))}
              </>
            )
          }
          status={
            dictation.state !== "idle" && (
              <DictationLine state={dictation.state} settings={settings} />
            )
          }
          tools={
            <>
              <Menu>
                <MenuTrigger asChild>
                  <IconButton
                    icon={Plus}
                    iconMotion="plus"
                    label="Attach"
                    tooltipSide="top"
                    disabled={disabled}
                  />
                </MenuTrigger>
                <MenuContent side="top" align="start">
                  <MenuLabel>Attach</MenuLabel>
                  <MenuNote>Bring in something that is not in Cilica yet.</MenuNote>
                  <MenuItem
                    icon={ImageIcon}
                    hint="PNG, JPG"
                    onSelect={() => imageInput.current?.click()}
                  >
                    Image
                  </MenuItem>
                  <MenuItem
                    icon={FileIcon}
                    hint="Text, Markdown, CSV"
                    onSelect={() => fileInput.current?.click()}
                  >
                    File
                  </MenuItem>
                  {isTauri && isMac && (
                    <MenuItem icon={Monitor} onSelect={() => void attachScreenshot()}>
                      Screenshot of a window
                    </MenuItem>
                  )}
                </MenuContent>
              </Menu>
              <IconButton
                icon={AtSign}
                label="Mention a note, person or category"
                tooltipSide="top"
                disabled={disabled}
                pressed={browsing}
                onClick={() => {
                  setBrowsing((open) => !open);
                  setHighlight(0);
                  composerRef.current?.focus();
                }}
              />
              <IconButton
                icon={Mic}
                iconMotion="mic"
                label={dictateLabel(dictation.state, settings)}
                tooltipSide="top"
                disabled={disabled || dictation.state === "transcribing"}
                pressed={dictation.state === "listening"}
                onClick={() => void dictation.toggle()}
              />
              {unseenImagesModel && (
                <ComposerMark
                  icon={ImageOff}
                  label="Images not included"
                  detail={`${unseenImagesModel} can't see images, so Cilica won't see the ones in this note.${readsImageText ? " It can still read text found in them." : ""}`}
                />
              )}
              <HandsPill auto={settings?.ai.auto_apply_edits ?? false} />
              <ModelPill />
            </>
          }
        />
      </div>
      <input
        ref={imageInput}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          void attachImages(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <input
        ref={fileInput}
        type="file"
        accept={TEXT_FILE_TYPES}
        multiple
        hidden
        onChange={(e) => {
          void attachFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
    </div>
  );
}

function attachmentIcon(attachment: Attachment): LucideIcon {
  return attachment.kind === "image" ? ImageIcon : FileIcon;
}

/** What `@query` could point at, from the notes, people and categories already loaded. */
function useMentionOptions(query: string, context: ViewContext, enabled: boolean): MentionOption[] {
  const { data: notes = [] } = useNotes();
  const { data: people = [] } = usePeople();
  const { data: categories = [] } = useCategories();
  const { data: openNote } = useNote(enabled ? (context.note_id ?? null) : null);
  return useMemo(
    () =>
      enabled
        ? mentionOptions({
            query,
            notes: notes.filter((n) => !n.deleted_at),
            people,
            categories,
            openNote: openNote ?? null,
          })
        : [],
    [enabled, query, notes, people, categories, openNote],
  );
}

/** The `@` menu: a listbox above the composer that the field drives with ↑ ↓ ↩. */
function MentionMenu({
  options,
  active,
  note,
  onHighlight,
  onPick,
}: {
  options: MentionOption[];
  active: number;
  note: string | null;
  onHighlight: (index: number) => void;
  onPick: (option: MentionOption) => void;
}) {
  const reduced = useReducedMotion() ?? false;
  return (
    <motion.div
      className="nt-menu nt-glass-strong nt-mention-menu"
      role="listbox"
      aria-label="Mention"
      initial={{ opacity: 0, scale: reduced ? 1 : 0.94, y: reduced ? 0 : 6 }}
      animate={{
        opacity: 1,
        scale: 1,
        y: 0,
        transition: reduced ? reducedTransition : springs.snappy,
      }}
    >
      {note && <MenuNote>{note}</MenuNote>}
      {options.map((option, i) => (
        <div key={`${option.mention.kind}:${option.mention.id ?? option.mention.label}`}>
          {option.group !== options[i - 1]?.group && (
            <div className="nt-menu-heading">{option.group}</div>
          )}
          <div
            role="option"
            tabIndex={-1}
            aria-selected={i === active}
            data-highlighted={i === active || undefined}
            className="nt-menu-item"
            onPointerMove={() => i !== active && onHighlight(i)}
            // The field must keep focus, so pick on pointer down instead of click.
            onPointerDown={(event) => {
              event.preventDefault();
              onPick(option);
            }}
          >
            <MenuItemBody
              icon={MENTION_ICONS[option.mention.kind]}
              dot={option.color ? swatchColor(option.color) : undefined}
              hint={option.hint}
            >
              {option.mention.label}
            </MenuItemBody>
          </div>
        </div>
      ))}
    </motion.div>
  );
}

/** The transcription model dictation runs on, and whether using it costs anything. */
function useDictationModel(settings: Settings | undefined): { name: string; local: boolean } {
  const { data: models = [] } = useSttModels();
  const transcription = settings?.transcription;
  if (!transcription || transcription.engine === "whisper_local") {
    const model = models.find((m) => m.id === transcription?.model_id);
    // Local models are listed by size ("Large v3 Turbo"): say whose they are.
    return { name: model ? `Whisper ${model.name}` : "Whisper", local: true };
  }
  return { name: providerName(transcription.engine), local: false };
}

function dictateLabel(state: DictationState, settings: Settings | undefined): string {
  if (state === "listening") return "Stop and write it down";
  if (state === "transcribing") return "Writing it down…";
  const engine = settings?.transcription.engine ?? "whisper_local";
  return engine === "whisper_local"
    ? `Dictate, with Whisper on ${THIS_DEVICE}`
    : `Dictate with ${providerName(engine)}. Uses your key and may cost`;
}

/** Under the field while you dictate: moving bars and the model that is listening. */
function DictationLine({
  state,
  settings,
}: {
  state: DictationState;
  settings: Settings | undefined;
}) {
  const model = useDictationModel(settings);
  return (
    <>
      <span
        className="nt-dictate-bars"
        data-still={state === "transcribing" || undefined}
        aria-hidden
      >
        {Array.from({ length: 14 }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed decorative bars
          <i key={i} style={{ "--i": i } as CSSProperties} />
        ))}
      </span>
      <span role="status">
        {state === "transcribing" ? "Writing it down with " : ""}
        <b>{model.name}</b>
        {model.local ? (
          ` on ${THIS_DEVICE}. Free, and audio stays here.`
        ) : (
          <>
            , your transcription model.{" "}
            <span className="nt-dictate-cost">Uses your key and may cost.</span>
          </>
        )}
      </span>
    </>
  );
}

/** How much Cilica may do in this conversation. Starts from Settings › AI. */
function HandsPill({ auto }: { auto: boolean }) {
  const chosen = useAssistantStore((s) => s.hands);
  const hands: Hands = chosen ?? (auto ? "apply_edits" : "ask_first");
  const current = HANDS.find((h) => h.value === hands) ?? HANDS[1];
  if (!current) return null;
  return (
    <Menu>
      <MenuTrigger asChild>
        <ComposerPill
          className="nt-composer-pill-firm"
          icon={current.icon}
          aria-label={`${current.label}. Change what Cilica may do`}
        >
          {current.label}
        </ComposerPill>
      </MenuTrigger>
      <MenuContent side="top" align="start">
        <MenuLabel>In this conversation</MenuLabel>
        {HANDS.map((option) => (
          <MenuItem
            key={option.value}
            icon={option.icon}
            hint={option.hint}
            checked={option.value === hands}
            onSelect={() => useAssistantStore.getState().setHands(option.value)}
          >
            {option.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** Which model answers. Shown only when more than one is set up in Settings › AI. */
function ModelPill() {
  const { data: settings } = useSettings();
  const { data: models = [] } = useAiModels();
  const { patch } = useUpdateSettings();
  if (!settings || models.length < 2) return null;
  const current = models.find((m) => m.id === settings.ai.model_id) ?? models[0];
  if (!current) return null;
  const groups = groupByProvider(models);
  return (
    <Menu>
      <MenuTrigger asChild>
        <ComposerPill
          icon={current.on_device ? Laptop : undefined}
          aria-label={`${current.name}. Change the model`}
        >
          {current.name}
        </ComposerPill>
      </MenuTrigger>
      <MenuContent side="top" align="end">
        {groups.map(([provider, list]) => (
          <div key={provider}>
            <MenuLabel>
              {list[0]?.on_device ? `${provider} · on ${THIS_DEVICE}` : provider}
            </MenuLabel>
            {list.map((model) => (
              <MenuItem
                key={model.id}
                icon={model.on_device ? Laptop : undefined}
                hint={model.ready ? undefined : "Not ready"}
                checked={model.id === current.id}
                onSelect={() => patch("ai", { model_id: model.id })}
              >
                {model.name}
              </MenuItem>
            ))}
          </div>
        ))}
        <MenuSeparator />
        <MenuItem icon={Settings2} iconMotion="gear" onSelect={() => openSettings("cilica")}>
          Manage models…
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

/** Models under their provider's name, in the order they were added. */
function groupByProvider(models: AiModelStatus[]): [string, AiModelStatus[]][] {
  const groups = new Map<string, AiModelStatus[]>();
  for (const model of models) {
    groups.set(model.provider_name, [...(groups.get(model.provider_name) ?? []), model]);
  }
  return [...groups];
}
