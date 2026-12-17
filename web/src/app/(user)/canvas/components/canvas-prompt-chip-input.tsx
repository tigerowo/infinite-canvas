"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent, RefObject } from "react";
import { createPortal } from "react-dom";
import { Image } from "antd";
import { FileText, Image as ImageIcon, Music2, Video, Wrench } from "lucide-react";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import type { CanvasAgentSkillSelection, VideoRange } from "../types";
import type { CanvasResourceReference } from "../utils/canvas-resource-references";

type CanvasPromptChipInputProps = {
    value: string;
    references: CanvasResourceReference[];
    videoRanges?: VideoRange[];
    inputRef?: RefObject<HTMLDivElement | null>;
    onChange: (value: string, ranges?: VideoRange[]) => void;
    onReferenceIdsChange?: (nodeIds: string[]) => void;
    onSubmit?: (value?: string, referenceIds?: string[]) => void;
    onPasteImage?: (file: File) => void;
    pendingReferences?: CanvasResourceReference[];
    skills?: CanvasAgentSkillSelection[];
    onSkillsChange?: (skills: CanvasAgentSkillSelection[]) => void;
    readOnly?: boolean;
    className?: string;
    style?: CSSProperties;
    placeholder?: string;
    placeholderClassName?: string;
};

type MentionState = {
    query: string;
    rect: DOMRect | null;
};

type PromptToken =
    | { type: "text"; value: string }
    | { type: "time"; range: VideoRange }
    | { type: "reference"; label: string };

export function CanvasPromptChipInput({ value, videoRanges, inputRef, references, onChange, onReferenceIdsChange, onSubmit, onPasteImage, pendingReferences, skills, onSkillsChange, readOnly, className, style, placeholder, placeholderClassName }: CanvasPromptChipInputProps) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const internalEditorRef = useRef<HTMLDivElement>(null);
    const editorRef = inputRef ?? internalEditorRef;
    const caretRangeRef = useRef<Range | null>(null);
    const skillIconRef = useRef<SVGSVGElement>(null);
    const timeChip = useRef<HTMLSpanElement>(null);
    const composingRef = useRef(false);
    const [isComposing, setIsComposing] = useState(false);
    const lastEmittedRef = useRef(value);
    const [mention, setMention] = useState<MentionState | null>(null);
    const [activeIndex, setActiveIndex] = useState(0);
    const [imagePreview, setImagePreview] = useState<string | null>(null);
    const [syncTick, setSyncTick] = useState(0);
    const activeReferences = useMemo(() => references.filter((reference) => reference.active), [references]);
    const referenceByLabel = useMemo(() => new Map(activeReferences.map((reference) => [reference.label, reference])), [activeReferences]);
    const activeLabels = useMemo(() => Array.from(new Set(activeReferences.map((reference) => reference.label))).sort((left, right) => right.length - left.length), [activeReferences]);
    const tokens = useMemo(() => parsePromptTokens(value, activeLabels, videoRanges), [activeLabels, value, videoRanges]);
    const candidates = useMemo(() => {
        if (!mention) return [];
        const query = mention.query.trim().toLowerCase();
        if (!query) return activeReferences;
        return activeReferences.filter((reference) => `${reference.label} ${reference.title} ${reference.kind} ${reference.text || ""}`.toLowerCase().includes(query));
    }, [activeReferences, mention]);

    useLayoutEffect(() => {
        const editor = editorRef.current;
        if (!editor) return;
        const focused = document.activeElement === editor;
        const timelineScroll = editor.hasAttribute("data-timeline-scroll");
        if (timelineScroll) editor.removeAttribute("data-timeline-scroll");
        if (focused && value === lastEmittedRef.current) return;
        editor.textContent = "";
        if (skillIconRef.current) skills?.forEach((skill) => editor.append("\uFEFF", createSkillChip(skill, theme, skillIconRef.current!)));
        tokens.forEach((token) => {
            if (token.type === "text") {
                editor.append(document.createTextNode(token.value));
                return;
            }
            if (token.type === "time") {
                const chip = timeChip.current!.cloneNode(true) as HTMLSpanElement;
                chip.dataset.refLabel = token.range.label;
                chip.dataset.start = String(token.range.start);
                chip.dataset.end = String(token.range.end);
                chip.append(token.range.label);
                editor.append("\uFEFF", chip);
                return;
            }
            const reference = referenceByLabel.get(token.label.replace(/^@/, ""));
            if (reference) { const chip = createReferenceChip(reference, theme, setImagePreview); chip.dataset.refLabel = token.label; editor.append("\uFEFF", chip); }
            else editor.append(document.createTextNode(token.label));
        });
        if (value.endsWith("\n")) editor.append("\uFEFF");
        if (videoRanges && value !== lastEmittedRef.current && (focused || timelineScroll)) {
            if (focused) placeCaretAtEnd(editor);
            editor.scrollTop = editor.scrollHeight;
        }
        lastEmittedRef.current = value;
    }, [referenceByLabel, skills, syncTick, theme, videoRanges, tokens, value]);

    useLayoutEffect(() => {
        const editor = editorRef.current;
        if (!editor) return;
        editor.querySelectorAll<HTMLElement>("[data-pending-reference='true']").forEach(removeReferenceChip);
        pendingReferences?.forEach((reference) => appendReferenceChip(editor, reference, theme, setImagePreview, true, caretRangeRef.current));
    }, [pendingReferences, theme]);

    const emitChange = (editor: HTMLElement) => {
        const ranges: VideoRange[] | undefined = videoRanges ? [] : undefined;
        const nextValue = serializePromptEditor(editor, ranges);
        lastEmittedRef.current = nextValue;
        onChange(nextValue, ranges);
        onReferenceIdsChange?.(referenceIdsFromEditor(editor));
        return nextValue;
    };

    const commitPendingReferences = () => {
        const editor = editorRef.current;
        const pendingChips = editor?.querySelectorAll<HTMLElement>("[data-pending-reference='true']");
        pendingChips?.forEach((chip) => delete chip.dataset.pendingReference);
        const nextValue = !editor ? value : pendingChips?.length ? emitChange(editor) : serializePromptEditor(editor);
        const referenceIds = editor ? referenceIdsFromEditor(editor) : [];
        return { value: nextValue, referenceIds };
    };

    const closeMention = () => {
        setMention(null);
        setActiveIndex(0);
    };

    const syncMention = () => {
        const selection = window.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
        if (range?.collapsed && editorRef.current?.contains(range.startContainer)) caretRangeRef.current = range.cloneRange();
        const text = textBeforeCaret();
        const match = /@([^\s@]*)$/.exec(text);
        if (!match || !activeReferences.length) {
            closeMention();
            return;
        }
        setMention({
            query: match[1] || "",
            rect: getCaretRect(),
        });
        setActiveIndex(0);
    };

    const syncFromEditor = () => {
        const editor = editorRef.current;
        if (!editor) return;
        if (isEmptyEditorPlaceholder(editor)) editor.replaceChildren();
        if (onSkillsChange) {
            const next = Array.from(editor.querySelectorAll("[data-skill-id]"), chip => skillByChip.get(chip)).filter(skill => skill !== undefined);
            if (next.length !== skills?.length || next.some((skill, i) => skill !== skills?.[i])) onSkillsChange(next);
        }
        emitChange(editor);
        syncMention();
    };

    const insertReference = (reference: CanvasResourceReference) => {
        const editor = editorRef.current;
        if (!editor) return;
        removeActiveMention();
        const chip = createReferenceChip(reference, theme, setImagePreview);
        chip.dataset.refLabel = `@${reference.label}`;
        insertPromptChip(editor, chip);
        closeMention();
        emitChange(editor);
    };

    const showPlaceholder = !isComposing && !value.trim() && !pendingReferences?.length && !skills?.length;

    return (
        <div className="relative w-full">
            <Wrench ref={skillIconRef} className="hidden size-3.5 shrink-0" aria-hidden />
            {videoRanges && <span hidden>
                <span ref={timeChip} contentEditable={false} className="mx-1 inline-flex h-6 items-center gap-1 rounded-md px-2 align-middle text-xs tabular-nums" style={{ background: theme.toolbar.activeBg, color: theme.node.text }}>
                    <Video className="size-3" />
                </span>
            </span>}
            {showPlaceholder && placeholder ? (
                <div className={`pointer-events-none absolute left-3 top-2 text-sm leading-5 ${placeholderClassName || ""}`} style={{ color: theme.node.placeholder }}>
                    {placeholder}
                </div>
            ) : null}

            <div
                ref={editorRef}
                contentEditable={!readOnly}
                suppressContentEditableWarning
                role="textbox"
                aria-multiline="true"
                aria-readonly={readOnly}
                aria-label={placeholder}
                className={`${className || ""} overflow-y-auto whitespace-pre-wrap break-words outline-none [&_[data-pending-reference=true]]:opacity-50`}
                style={{ ...style, cursor: "text", WebkitUserModify: readOnly ? undefined : "read-write-plaintext-only" }}
                onFocus={commitPendingReferences}
                onPointerDown={commitPendingReferences}
                onInput={(event) => {
                    if (composingRef.current) return;
                    normalizePromptBreak(event.currentTarget);
                    syncFromEditor();
                }}
                onCopy={(event) => {
                    const selection = window.getSelection();
                    if (!selection?.rangeCount) return;
                    event.preventDefault();
                    event.clipboardData.setData("text/plain", serializePromptNodes(selection.getRangeAt(0).cloneContents().childNodes).replace(/\uFEFF/g, ""));
                }}
                onPaste={(event) => {
                    const image = Array.from(event.clipboardData.files).find((file) => file.type.startsWith("image/"));
                    if (image && onPasteImage) {
                        event.preventDefault();
                        onPasteImage(image);
                        return;
                    }
                    const text = event.clipboardData.getData("text/plain");
                    if (!text) return;

                    event.preventDefault();

                    const selection = window.getSelection();
                    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
                    if (!range) return;

                    range.deleteContents();

                    const textNode = document.createTextNode(text);
                    range.insertNode(textNode);
                    range.setStartAfter(textNode);
                    range.collapse(true);
                    selection?.removeAllRanges();
                    selection?.addRange(range);

                    syncFromEditor();
                }}
                onCompositionStart={() => {
                    composingRef.current = true;
                    setIsComposing(true);
                }}
                onCompositionEnd={() => {
                    composingRef.current = false;
                    setIsComposing(false);
                    syncFromEditor();
                }}
                onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                    event.stopPropagation();
                    const committed = commitPendingReferences();

                    const nativeEvent = event.nativeEvent;
                    const isComposing = composingRef.current || nativeEvent.isComposing || nativeEvent.keyCode === 229;
                    if (isComposing) return;

                    if (mention && candidates.length) {
                        if (event.key === "ArrowDown") {
                            event.preventDefault();
                            setActiveIndex((index) => (index + 1) % candidates.length);
                            return;
                        }

                        if (event.key === "ArrowUp") {
                            event.preventDefault();
                            setActiveIndex((index) => (index - 1 + candidates.length) % candidates.length);
                            return;
                        }

                        if (event.key === "Enter") {
                            event.preventDefault();
                            insertReference(candidates[Math.min(activeIndex, candidates.length - 1)]);
                            return;
                        }

                        if (event.key === "Escape") {
                            event.preventDefault();
                            closeMention();
                            return;
                        }
                    }

                    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && onSubmit) {
                        event.preventDefault();
                        onSubmit(committed.value, committed.referenceIds);
                        return;
                    }

                    preparePromptKey(event);
                    requestAnimationFrame(syncMention);
                }}
                onPointerUp={() => {
                    requestAnimationFrame(syncMention);
                }}
                onBlur={(event) => {
                    window.setTimeout(closeMention, 120);
                    if (videoRanges && event.currentTarget.querySelectorAll("[data-start]").length !== videoRanges.length) {
                        setSyncTick((n) => n + 1);
                    }
                }}
            />

            {mention && candidates.length ? (
                <MentionMenu
                    rect={mention.rect}
                    references={candidates}
                    activeIndex={Math.min(activeIndex, candidates.length - 1)}
                    theme={theme}
                    onSelect={insertReference}
                />
            ) : null}

            {imagePreview ? (
                <Image.PreviewGroup
                    items={[{ src: imagePreview, alt: "引用图片预览" }]}
                    preview={{
                        open: true,
                        onOpenChange: (open) => {
                            if (!open) setImagePreview(null);
                        },
                    }}
                />
            ) : null}
        </div>
    );
}

function MentionMenu({
    rect,
    references,
    activeIndex,
    theme,
    onSelect,
}: {
    rect: DOMRect | null;
    references: CanvasResourceReference[];
    activeIndex: number;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    onSelect: (reference: CanvasResourceReference) => void;
}) {
    const selectedRef = useRef(false);
    const activeItemRef = useRef<HTMLButtonElement | null>(null);

    useEffect(() => {
        activeItemRef.current?.scrollIntoView({ block: "nearest" });
    }, [activeIndex, references]);

    const selectReference = (reference: CanvasResourceReference) => {
        if (selectedRef.current) return;
        selectedRef.current = true;
        onSelect(reference);
    };
    const stopCanvasInteraction = (event: PointerEvent | MouseEvent) => {
        event.stopPropagation();
    };
    const menuWidth = 256;
    const maxMenuHeight = 224;
    const menuHeight = Math.min(maxMenuHeight, references.length * 48 + 8);
    const gap = 6;
    const anchor = rect || new DOMRect(16, 16, 0, 0);
    const left = clamp(anchor.left, 8, window.innerWidth - menuWidth - 8);
    const showAbove = anchor.bottom + gap + menuHeight > window.innerHeight && anchor.top - gap - menuHeight >= 8;
    const top = clamp(showAbove ? anchor.top - gap - menuHeight : anchor.bottom + gap, 8, window.innerHeight - menuHeight - 8);

    return createPortal(
        <div
            data-canvas-resource-mention-menu="true"
            className="fixed z-[1100] max-h-56 w-64 overflow-y-auto rounded-xl border p-1 shadow-2xl backdrop-blur-md"
            style={{
                left,
                top,
                background: theme.toolbar.panel,
                borderColor: theme.toolbar.border,
                color: theme.node.text,
            }}
            onPointerDown={stopCanvasInteraction}
            onMouseDown={stopCanvasInteraction}
            onClick={(event) => {
                event.stopPropagation();
            }}
        >
            {references.map((reference, index) => (
                <button
                    key={reference.id}
                    ref={index === activeIndex ? activeItemRef : undefined}
                    type="button"
                    className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition"
                    style={{
                        background: index === activeIndex ? theme.toolbar.activeBg : "transparent",
                        color: index === activeIndex ? theme.toolbar.activeText : theme.node.text,
                    }}
                    onPointerDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        selectReference(reference);
                    }}
                    onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        selectReference(reference);
                    }}
                >
                    <ReferencePreview reference={reference} />

                    <span className="min-w-0 flex-1">
                        <span className="block font-medium">{reference.label}</span>
                        <span className="block truncate opacity-65">{reference.text || reference.title}</span>
                    </span>
                </button>
            ))}
        </div>,
        document.body,
    );
}

function ReferencePreview({ reference }: { reference: CanvasResourceReference }) {
    if (reference.kind === "image" && reference.previewUrl) {
        return <img src={reference.previewUrl} alt="" className="size-9 shrink-0 rounded-md object-cover" />;
    }
    if (reference.kind === "video" && reference.previewUrl) {
        return <video src={reference.previewUrl} className="size-9 shrink-0 rounded-md bg-black object-cover" muted preload="metadata" />;
    }
    const Icon = reference.kind === "audio" ? Music2 : reference.kind === "video" ? Video : reference.kind === "image" ? ImageIcon : FileText;
    return (
        <span className="grid size-9 shrink-0 place-items-center rounded-md bg-black/10">
            <Icon className="size-4" />
        </span>
    );
}

function createReferenceChip(
    reference: CanvasResourceReference,
    theme: (typeof canvasThemes)[keyof typeof canvasThemes],
    onImagePreview: (url: string) => void,
) {
    const wrapper = document.createElement("span");
    wrapper.contentEditable = "false";
    wrapper.dataset.refLabel = reference.label;
    wrapper.dataset.refNodeId = reference.nodeId;
    if (reference.kind === "image" && reference.previewUrl) {
        const image = document.createElement("img");
        image.src = reference.previewUrl;
        image.alt = reference.title;
        image.className = "size-6 rounded object-cover";
        wrapper.className = "mx-px inline-flex size-6 items-center justify-center overflow-hidden rounded align-middle";
        wrapper.appendChild(image);
        wrapper.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            onImagePreview(reference.previewUrl || "");
        });
        return wrapper;
    }

    wrapper.className = "mx-px inline-flex h-6 max-w-40 items-center justify-center overflow-hidden rounded-md border px-1 text-xs leading-none align-middle";
    wrapper.style.background = theme.toolbar.panel;
    wrapper.style.borderColor = theme.node.stroke;
    wrapper.style.color = theme.node.text;
    wrapper.title = reference.text || reference.title;
    const text = document.createElement("span");
    text.className = "block truncate";
    text.textContent = reference.kind === "text" ? reference.text || reference.title : reference.label;
    wrapper.appendChild(text);
    return wrapper;
}

const skillByChip = new WeakMap<Element, CanvasAgentSkillSelection>();

function createSkillChip(skill: CanvasAgentSkillSelection, theme: (typeof canvasThemes)[keyof typeof canvasThemes], wrenchIcon: SVGSVGElement) {
    const wrapper = document.createElement("span");
    skillByChip.set(wrapper, skill);
    wrapper.contentEditable = "false";
    wrapper.dataset.skillId = skill.id;
    wrapper.dataset.skillSource = skill.source;
    wrapper.className = "mx-px inline-flex h-6 max-w-48 items-center gap-1 overflow-hidden rounded-md border px-1.5 text-xs font-medium leading-none align-middle";
    wrapper.style.background = theme.toolbar.panel;
    wrapper.style.borderColor = theme.node.stroke;
    wrapper.style.color = theme.node.text;
    wrapper.title = skill.name;
    const icon = wrenchIcon.cloneNode(true) as SVGSVGElement;
    icon.classList.remove("hidden");
    const text = document.createElement("span");
    text.className = "block truncate";
    text.textContent = skill.name;
    wrapper.append(icon, text);
    return wrapper;
}

function appendReferenceChip(
    editor: HTMLElement,
    reference: CanvasResourceReference,
    theme: (typeof canvasThemes)[keyof typeof canvasThemes],
    onImagePreview: (url: string) => void,
    pending = false,
    caret?: Range | null,
) {
    const chip = createReferenceChip(reference, theme, onImagePreview);
    if (pending) chip.dataset.pendingReference = "true";
    insertPromptChip(editor, chip, caret ?? null);
}

function removeReferenceChip(chip: HTMLElement) {
    const prev = chip.previousSibling;
    const next = chip.nextSibling;
    if (prev instanceof Text && prev.data === "\uFEFF") prev.remove();
    if (next instanceof Text && /^ ?$/.test(next.data)) next.remove();
    chip.remove();
}

export function normalizePromptBreak(editor: HTMLElement) {
    const selection = window.getSelection();
    const node = editor.lastChild;
    if (node instanceof Text && node.data === "\n" && selection?.isCollapsed && selection.anchorNode === node && selection.anchorOffset === 0) node.data = "\uFEFF";
}

function referenceIdsFromEditor(editor: HTMLElement) {
    return Array.from(new Set(Array.from(editor.querySelectorAll<HTMLElement>("[data-ref-node-id]")).map((chip) => chip.dataset.refNodeId).filter((id): id is string => Boolean(id))));
}

export function serializePromptEditor(editor: HTMLElement, ranges?: VideoRange[]) {
    return serializePromptNodes(editor.childNodes, ranges).replace(/\uFEFF/g, "");
}

function isEmptyEditorPlaceholder(editor: HTMLElement) {
    if (editor.childNodes.length !== 1) return false;
    const child = editor.firstChild;
    if (!(child instanceof HTMLElement)) return false;
    if (child.tagName === "BR") return true;
    return (child.tagName === "DIV" || child.tagName === "P")
        && child.childNodes.length <= 1
        && (!child.firstChild || child.firstChild instanceof HTMLBRElement);
}

function serializePromptNodes(nodes: NodeListOf<ChildNode>, ranges?: VideoRange[], state = { text: "", emptyLine: true, pendingBr: false }, group = { hasContent: false, afterBlock: false }) {
    // BR 延后到下一段行内内容再输出，块边界负责换行并丢弃行末占位 BR。
    nodes.forEach((node) => {
        const element = node instanceof HTMLElement ? node : null;
        const text = node.nodeType === Node.TEXT_NODE ? node.textContent || "" : element?.dataset.refLabel;
        const block = element?.tagName === "DIV" || element?.tagName === "P";
        const br = element?.tagName === "BR";
        if (!text && !block && !br && !element?.dataset.skillId) {
            if (element) serializePromptNodes(element.childNodes, ranges, state, group);
            return;
        }
        if (block || group.afterBlock) {
            if (group.hasContent && (state.emptyLine || !state.text.endsWith("\n"))) state.text += "\n";
            state.pendingBr = false;
            state.emptyLine = true;
            group.afterBlock = false;
        }
        if (block) {
            serializePromptNodes(element!.childNodes, ranges, state);
            state.pendingBr = false;
            group.afterBlock = true;
        } else {
            if (state.pendingBr) {
                state.text += "\n";
                state.emptyLine = true;
            }
            state.pendingBr = br;
            if (text) {
                if (ranges && element?.dataset.start !== undefined) {
                    ranges.push({ offset: state.text.replace(/\uFEFF/g, "").length, label: text, start: Number(element.dataset.start), end: Number(element.dataset.end) });
                }
                state.text += text;
                state.emptyLine = false;
            }
        }
        group.hasContent = true;
    });
    return state.text;
}

function removeActiveMention() {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const text = textBeforeCaret();
    const match = /@([^\s@]*)$/.exec(text);
    if (!match) return;
    range.setStart(range.startContainer, Math.max(0, range.startOffset - (match[1] || "").length - 1));
    range.deleteContents();
}

export function insertPromptChip(editor: HTMLElement, chip: HTMLElement, caret?: Range | null) {
    const selection = window.getSelection();
    const range = caret === undefined && selection?.rangeCount ? selection.getRangeAt(0) : caret;
    if (!range || !editor.contains(range.startContainer)) {
        editor.append("\uFEFF", chip, " ");
        if (caret === undefined) placeCaretAtEnd(editor);
        editor.scrollTop = editor.scrollHeight;
        return;
    }
    const after = range.cloneRange();
    after.setEnd(editor, editor.childNodes.length);
    const trail = document.createTextNode(after.toString() ? "" : " ");
    range.insertNode(chip);
    chip.before("\uFEFF");
    chip.after(trail);
    range.setStartAfter(trail);
    range.collapse(true);
}

export function promptSeparator(before: string | undefined, after: string | undefined) {
    const atEnd = after === undefined || after === "\n";
    if ((before === "\n" && atEnd) || (before === " " && (atEnd || after === " "))) return "left";
    if (before === undefined && (after === "\n" || after === " ")) return "right";
}

export function preparePromptKey({ key, currentTarget: editor, ctrlKey, metaKey, altKey }: KeyboardEvent<HTMLDivElement>) {
    if (!editor.isContentEditable || ctrlKey || metaKey || altKey) return;
    const deleting = key === "Backspace" || key === "Delete";
    if (!deleting && key.length > 1 && !["Enter", "ArrowLeft", "ArrowRight"].includes(key)) return;
    const selection = window.getSelection();
    if (!selection?.rangeCount || !editor.contains(selection.anchorNode)) return;
    const range = selection.getRangeAt(0);
    let chip: Node | null;
    if (range.collapsed) {
        // 只跳过占位字符，空格和换行交给浏览器处理。
        const back = key !== "Delete" && key !== "ArrowRight";
        const { startContainer: node, startOffset: offset } = range;
        chip = node instanceof Text ? node : node.childNodes[offset - Number(back)];
        while (chip instanceof Text) {
            let i = chip === node ? offset : back ? chip.length : 0;
            while (chip.data[i - Number(back)] === "\uFEFF") {
                i += back ? -1 : 1;
                selection.collapse(chip, i);
            }
            if (back ? i > 0 : i < chip.length) return;
            chip = back ? chip.previousSibling : chip.nextSibling;
        }
        if (!deleting || !(chip instanceof HTMLElement) || chip.contentEditable !== "false") return;
    } else {
        if (!deleting) return;
        const chips = Array.from(editor.querySelectorAll("[contenteditable=false]")).filter(el => range.intersectsNode(el));
        chip = chips[0];
        if (chips.length !== 1 || range.toString().replace(/\uFEFF/g, "") !== chip.textContent) return;
    }
    // 扩展原生删除范围，让浏览器保留撤销记录。
    const removal = document.createRange();
    removal.selectNode(chip);
    let left = chip.previousSibling;
    let right = chip.nextSibling;
    if (left instanceof Text && left.data.endsWith("\uFEFF")) removal.setStart(left, left.length - 1);
    while (left instanceof Text && !left.data.replace(/\uFEFF/g, "")) left = left.previousSibling;
    while (right instanceof Text && !right.data.replace(/\uFEFF/g, "")) right = right.nextSibling;
    const before = left instanceof Text ? left.data.replace(/\uFEFF+$/, "") : "";
    const after = right instanceof Text ? right.data : "";
    const reference = chip instanceof HTMLElement && (chip.dataset.refNodeId || chip.dataset.referenceNodeId);
    const side = reference && right instanceof Text && !right.nextElementSibling && right.wholeText === " "
        ? "right"
        : promptSeparator(left ? before.slice(-1) : undefined, right ? after.slice(0, 1) : undefined);
    if (side === "left" && left) removal.setStart(left, before.length - 1);
    if (side === "right" && right) removal.setEnd(right, 1);
    selection.removeAllRanges();
    selection.addRange(removal);
}

function textBeforeCaret() {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return "";
    const range = selection.getRangeAt(0).cloneRange();
    const editor = closestPromptEditor(range.startContainer);
    if (!editor) return "";
    range.setStart(editor, 0);
    return range.toString();
}

function getCaretRect(): DOMRect | null {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return null;
    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    if (rect.width || rect.height || rect.left || rect.top) return rect;
    const editor = closestPromptEditor(range.startContainer);
    return editor?.getBoundingClientRect() || null;
}

function closestPromptEditor(node: Node) {
    const element = node instanceof Element ? node : node.parentElement;
    return element?.closest("[contenteditable='true']") || null;
}

function placeCaretAtEnd(element: HTMLElement) {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
}

function parsePromptTokens(value: string, labels: string[], ranges?: VideoRange[]): PromptToken[] {
    if (ranges?.length) {
        const result: PromptToken[] = [];
        let cursor = 0;
        for (const range of ranges) {
            if (range.offset < cursor || !value.startsWith(range.label, range.offset)) continue;
            result.push(...parsePromptTokens(value.slice(cursor, range.offset), labels), { type: "time", range });
            cursor = range.offset + range.label.length;
        }
        return result.concat(parsePromptTokens(value.slice(cursor), labels));
    }
    if (!labels.length) return value ? [{ type: "text", value }] : [];
    const pattern = new RegExp(`@?(${labels.map(escapeRegExp).join("|")})`, "g");
    const tokens: PromptToken[] = [];
    let lastIndex = 0;
    for (const match of value.matchAll(pattern)) {
        if (match.index === undefined) continue;
        if (match.index > lastIndex) {
            tokens.push({
                type: "text",
                value: value.slice(lastIndex, match.index),
            });
        }
        tokens.push({
            type: "reference",
            label: match[0],
        });
        lastIndex = match.index + match[0].length;
    }
    if (lastIndex < value.length) {
        tokens.push({
            type: "text",
            value: value.slice(lastIndex),
        });
    }
    return tokens;
}

function escapeRegExp(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function clamp(value: number, min: number, max: number) {
    if (max < min) return min;
    return Math.min(Math.max(value, min), max);
}
