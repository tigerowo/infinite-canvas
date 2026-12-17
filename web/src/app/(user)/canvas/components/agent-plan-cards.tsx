"use client";

import { useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ListChecks, PencilLine } from "lucide-react";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import type { CanvasAssistantQuestion } from "../types";

type Answer = { selected?: number; note?: string };
export function answerText(item: CanvasAssistantQuestion, answer?: Answer) {
    const choice = answer?.selected === undefined ? "" : item.options[answer.selected] || "";
    return [choice, answer?.note?.trim()].filter(Boolean).join(" · ");
}

export function decisionText(questions: CanvasAssistantQuestion[], answers: Answer[], reviewPlan: boolean, revision?: string, screenwriting = false) {
    const lines = questions.map((item, index) => {
        const answer = answerText(item, answers[index]);
        return answer ? item.question + " → " + answer : "";
    });
    if (revision !== undefined) {
        if (!revision.trim()) return "";
        return [...lines.filter(Boolean), screenwriting ? "请在编剧模式下修改，给我完整新版，暂不制作。" : "请先修改计划，等我确认后再执行。", revision.trim()].join("\n");
    }
    if (lines.some(line => !line)) return "";
    if (reviewPlan && screenwriting && !questions.length) lines.push("我确认最新的剧本和分镜，退出编剧模式，按此稿和已确认的要求开始制作。");
    else if (reviewPlan && !screenwriting) lines.push("我确认这份创作计划，请按计划和我的补充要求执行。");
    return lines.join("\n");
}

export function AssistantChoiceCard({ questions, onSubmit, reviewPlan: hasProposal, screenwriting = false, children }: {
    questions: CanvasAssistantQuestion[];
    onSubmit: (text: string, executePlan: boolean) => Promise<void>;
    reviewPlan: boolean;
    screenwriting?: boolean;
    children: ReactNode;
}) {
    const theme = canvasThemes[useThemeStore(s => s.theme)];
    // A draft may accompany an open question. Answering it never starts production.
    const reviewPlan = hasProposal && (!screenwriting || !questions.length);
    const [index, setIndex] = useState(0);
    const [answers, setAnswers] = useState<Answer[]>([]);
    const [editing, setEditing] = useState(false);
    const [revision, setRevision] = useState("");
    const [sending, setSending] = useState(false);
    const busy = useRef(false);
    const question = questions.at(index);
    const current = answers[index] || {};
    const answered = (i: number) => !!answerText(questions[i], answers[i]);
    const firstMissing = questions.findIndex((_, i) => !answered(i));
    const preview = !question;
    const progress = questions.filter((_, i) => answered(i)).length;
    const primary = { background: theme.node.text, color: theme.node.panel };
    function change(patch: Answer) {
        setAnswers(previous => {
            const next = [...previous];
            next[index] = { ...next[index], ...patch };
            return next;
        });
    }
    async function advance() {
        if (busy.current) return;
        if (!editing && question && (!answered(index) || questions.length > 1 || reviewPlan)) {
            if (answered(index)) setIndex(index + 1 === questions.length && firstMissing >= 0 ? firstMissing : index + 1);
            return;
        }
        const text = decisionText(questions, answers, reviewPlan, editing ? revision : undefined, screenwriting);
        if (!text) return;
        busy.current = true;
        setSending(true);
        try { await onSubmit(text, reviewPlan && !editing); }
        finally { busy.current = false; setSending(false); }
    }
    return <form aria-label={reviewPlan ? screenwriting ? "审阅剧本与分镜" : "审阅创作计划" : "确认创作选择"}
        onSubmit={e => { e.preventDefault(); void advance(); }}
        className="my-1 w-full min-w-0 overflow-hidden rounded-2xl border text-sm shadow-sm"
        style={{ background: theme.node.panel, borderColor: theme.node.stroke }}>
        <div className="flex items-center gap-2 border-b px-3.5 py-2.5 text-xs font-medium" style={{borderColor:theme.node.stroke}}>
            <ListChecks className="size-4" aria-hidden />
            {screenwriting ? reviewPlan ? "剧本与分镜" : "编剧模式 · 创作选择" : reviewPlan ? "创作计划" : "待你确认"}
            {questions.length > 0 && <span className="ml-auto font-normal tabular-nums opacity-70" aria-live="polite">已答 {progress} / {questions.length}</span>}
        </div>
        <div className="space-y-3 p-3.5">
            <div className="whitespace-normal leading-6">{children}</div>
            {questions.length > 1 && !editing && <nav aria-label="问题导航" className="flex flex-wrap gap-1">
                {questions.map((q, i) => <button key={i} type="button" aria-current={index === i ? "step" : undefined}
                    onClick={() => setIndex(i)} className="flex max-w-full items-center gap-1 rounded-full border border-current/15 px-2.5 py-1 text-xs"
                    style={index === i ? primary : {}}>
                    {answered(i) ? <Check className="size-3 shrink-0" aria-label="已答"/> : i + 1}
                    <span className="truncate">{q.header || "问题"}</span>
                </button>)}
                <button type="button" disabled={firstMissing >= 0} onClick={()=>setIndex(questions.length)}
                    className="rounded-full border border-current/15 px-2.5 py-1 text-xs disabled:opacity-40" style={preview ? primary : {}}>核对</button>
            </nav>}
            {editing ? <label className="grid gap-2 font-medium">{screenwriting ? "希望怎样修改剧本或分镜？" : "希望怎样修改计划？"}
                <textarea autoFocus rows={3} value={revision} onChange={e=>setRevision(e.target.value)}
                    className="resize-y rounded-xl border border-current/20 bg-transparent px-3 py-2 font-normal" placeholder={screenwriting ? "写下修改意见，我会保留其他已确认的内容" : "写下调整意见，我会先更新计划"}/>
            </label> : question ? <fieldset className="grid min-w-0 gap-1.5" key={index}>
                <legend className="mb-2 whitespace-pre-wrap font-medium leading-5 [overflow-wrap:anywhere]">{question.question}</legend>
                {question.options.map((option,i) => {
                    const selected=current.selected===i;
                    return <label key={i} className="flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 transition-colors hover:border-current/50 has-focus-visible:ring-2 has-focus-visible:ring-current/40"
                        style={{borderColor:selected?theme.node.activeStroke:theme.node.stroke,background:selected?theme.toolbar.activeBg:undefined}}>
                        <input type="radio" name="answer" className="sr-only" checked={selected} onChange={()=>change({selected:i})}/>
                        <span aria-hidden className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-md border border-current/25 text-xs" style={selected?primary:{}}>
                            {selected?<Check className="size-3.5"/>:i+1}
                        </span>
                        <span className="min-w-0 flex-1 whitespace-pre-wrap leading-5 [overflow-wrap:anywhere]">
                            {option}
                            {question.recommendedIndex===i && <span className="ml-1.5 inline-block rounded-md bg-emerald-500/10 px-1.5 text-xs text-emerald-700 dark:text-emerald-400">推荐</span>}
                            {question.descriptions?.[i] && <span className="mt-0.5 block text-xs leading-5 opacity-70">{question.descriptions[i]}</span>}
                        </span>
                    </label>;
                })}
                {current.selected!==undefined && <button type="button" onClick={()=>change({selected:undefined})} className="justify-self-end text-xs opacity-70">清除选择</button>}
                <textarea rows={2} value={current.note || ""} aria-label={"自定义回答或补充说明 "+question.question}
                    onChange={e=>change({note:e.target.value})} placeholder={current.selected===undefined?"也可以直接写下你的想法":"补充说明（可选）"}
                    className="mt-1 resize-y rounded-xl border border-current/15 bg-transparent px-3 py-2 text-sm leading-5"/>
            </fieldset> : questions.length>0 ? <div className="grid gap-2">
                {questions.map((q,i)=><button type="button" key={i} onClick={()=>setIndex(i)}
                    className="flex items-center gap-2 rounded-xl border border-current/15 p-2.5 text-left">
                    <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]"><span className="block text-xs opacity-65">{q.question}</span>{answerText(q,answers[i])}</span>
                    <PencilLine className="size-3.5 shrink-0" aria-label="修改回答"/>
                </button>)}
            </div>:null}
            {screenwriting && reviewPlan && !editing && <p className="text-xs opacity-70">文稿已留在对话中。开始制作将退出编剧模式。</p>}
            <div className="flex flex-wrap items-center gap-2">
                {editing ? <button type="button" onClick={()=>setEditing(false)} className="py-1 text-xs">{screenwriting ? "返回文稿" : "返回计划"}</button>
                    : <>
                        {index>0 && <button type="button" className="flex items-center text-xs" onClick={()=>setIndex(index-1)}><ChevronLeft className="size-3.5"/>上一题</button>}
                        {reviewPlan && <button type="button" onClick={()=>setEditing(true)} className="rounded-lg border border-current/20 px-2.5 py-1.5 text-xs">{screenwriting ? "修改文稿" : "修改计划"}</button>}
                    </>}
                <button type="submit" disabled={sending || (editing ? !revision.trim() : question ? !answered(index) : firstMissing>=0)}
                    className="ml-auto flex items-center gap-1 rounded-lg px-3 py-2 text-xs font-medium disabled:opacity-35" style={primary}>
                    {editing?"提交修改意见":preview ? reviewPlan?(screenwriting?"确认并开始制作":"按计划执行"):"提交回答":index<questions.length-1?"下一题":questions.length>1||reviewPlan?"核对回答":"提交回答"}
                    <ChevronRight className="size-3.5" aria-hidden/>
                </button>
            </div>
        </div>
    </form>;
}
