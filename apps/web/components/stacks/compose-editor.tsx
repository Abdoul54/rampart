"use client";

import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { yaml } from "@codemirror/lang-yaml";
import { bracketMatching, foldGutter, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { type Diagnostic, lintGutter, setDiagnostics } from "@codemirror/lint";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as placeholderExt,
} from "@codemirror/view";
import type { StackIssue } from "@rampart/shared";
import { tags as t } from "@lezer/highlight";
import { useEffect, useRef } from "react";

/** Our tokens. Syntax stays in neutral greys: colour is reserved for meaning. */
const theme = EditorView.theme(
  {
    "&": { backgroundColor: "#0F1011", color: "#E4E5E8", fontSize: "12px", height: "100%" },
    ".cm-scroller": { fontFamily: '"Martian Mono Variable", ui-monospace, monospace', fontStretch: "87.5%", lineHeight: "1.6" },
    ".cm-content": { caretColor: "#5E64E6", padding: "8px 0" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#5E64E6" },
    "&.cm-focused": { outline: "none" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "#2A2B2F" },
    ".cm-gutters": { backgroundColor: "#0F1011", color: "#62666D", border: "none", borderRight: "1px solid #1E1F22" },
    ".cm-activeLine": { backgroundColor: "#131416" },
    ".cm-activeLineGutter": { backgroundColor: "#131416", color: "#8A8F98" },
    ".cm-foldPlaceholder": { backgroundColor: "#131416", border: "1px solid #2A2B2F", color: "#8A8F98" },
    ".cm-panels": { backgroundColor: "#131416", color: "#E4E5E8", borderColor: "#1E1F22" },
    ".cm-panels input, .cm-panels button": { fontSize: "12px" },
    ".cm-searchMatch": { backgroundColor: "#5E64E633" },
    ".cm-selectionMatch": { backgroundColor: "#2A2B2F" },
    ".cm-tooltip": { backgroundColor: "#131416", border: "1px solid #2A2B2F", color: "#E4E5E8" },
    ".cm-diagnostic-error": { borderLeftColor: "#F2777A" },
    ".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy #F2777A" },
    ".cm-placeholder": { color: "#62666D" },
  },
  { dark: true },
);

const highlight = HighlightStyle.define([
  { tag: [t.propertyName, t.definition(t.propertyName)], color: "#E4E5E8", fontWeight: "500" },
  { tag: [t.string, t.special(t.string)], color: "#B8BCC4" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "#C9CCD3" },
  { tag: [t.comment, t.lineComment], color: "#8A8F98", fontStyle: "italic" },
  { tag: [t.punctuation, t.separator, t.bracket, t.squareBracket, t.brace], color: "#8A8F98" },
  { tag: [t.labelName, t.meta, t.typeName], color: "#8A8F98" },
]);

function diagnostics(view: EditorView, issues: (StackIssue & { warning?: boolean })[]): Diagnostic[] {
  const doc = view.state.doc;
  return issues
    .filter((i) => i.line && i.line <= doc.lines)
    .map((i) => {
      const line = doc.line(i.line ?? 1);
      return { from: line.from, to: Math.max(line.from, line.to), severity: i.warning ? ("warning" as const) : ("error" as const), message: i.message };
    });
}

export function ComposeEditor({
  value,
  onChange,
  readOnly = false,
  issues = [],
  label,
  placeholder,
}: {
  value: string;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  issues?: (StackIssue & { warning?: boolean })[];
  label: string;
  placeholder?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const editable = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Create once; later prop changes are applied below.
  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          foldGutter(),
          lintGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          search({ top: true }),
          yaml(),
          syntaxHighlighting(highlight),
          theme,
          EditorState.tabSize.of(2),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          editable.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          EditorView.contentAttributes.of({ "aria-label": label }),
          ...(placeholder ? [placeholderExt(placeholder)] : []),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) onChangeRef.current?.(u.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- created once
  }, []);

  // External value changes (reset, reload) replace the document.
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
    }
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({
      effects: editable.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
    });
  }, [readOnly]);

  useEffect(() => {
    const v = view.current;
    if (v) v.dispatch(setDiagnostics(v.state, diagnostics(v, issues)));
  }, [issues]);

  return <div ref={host} className="h-full min-h-0 overflow-hidden" />;
}
