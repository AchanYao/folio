import { useEffect, useRef } from "react";
import { Compartment, EditorState, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { HighlightStyle, bracketMatching, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { loadCodeMirrorLanguage } from "./codemirror-languages";

export type LineHighlightRange = {
  start: number;
  end: number;
};

const setHighlightLinesEffect = StateEffect.define<LineHighlightRange | null>();

const highlightedLineDecoration = Decoration.line({ class: "cm-ws-located-line" });

function buildLineDecorations(doc: EditorState["doc"], range: LineHighlightRange | null): DecorationSet {
  if (!range || doc.lines === 0) return Decoration.none;
  const start = Math.max(1, Math.min(range.start, doc.lines));
  const end = Math.max(start, Math.min(range.end, doc.lines));
  const builder = new RangeSetBuilder<Decoration>();
  for (let n = start; n <= end; n += 1) {
    const line = doc.line(n);
    builder.add(line.from, line.from, highlightedLineDecoration);
  }
  return builder.finish();
}

const highlightLinesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setHighlightLinesEffect)) {
        next = buildLineDecorations(tr.state.doc, effect.value);
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * 100% CSS-token driven CodeMirror 6 theme adapting automatically across all 8 palettes.
 */
const folioEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "hsl(var(--background))",
    color: "hsl(var(--foreground))",
    fontFamily: "var(--mono)",
    fontSize: "13px",
    lineHeight: "1.6",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--mono)",
    overscrollBehavior: "contain",
  },
  ".cm-content": {
    padding: "10px 0 32px",
    caretColor: "hsl(var(--primary))",
  },
  ".cm-line": {
    padding: "0 16px 0 12px",
  },
  ".cm-gutters": {
    backgroundColor: "hsl(var(--background))",
    color: "hsl(var(--muted-foreground))",
    borderRight: "1px solid hsl(var(--border))",
    fontVariantNumeric: "tabular-nums",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 10px 0 14px",
    minWidth: "46px",
  },
  ".cm-activeLine": {
    backgroundColor: "hsl(var(--accent) / 0.35)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "hsl(var(--accent) / 0.45)",
    color: "hsl(var(--foreground))",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "hsl(var(--primary) / 0.2)",
  },
  "&.cm-focused .cm-selectionBackground": {
    backgroundColor: "hsl(var(--primary) / 0.26)",
  },
  ".cm-cursor": {
    borderLeftColor: "hsl(var(--primary))",
  },
  ".cm-matchingBracket": {
    backgroundColor: "hsl(var(--accent))",
    outline: "1px solid hsl(var(--primary) / 0.45)",
  },
  ".cm-ws-located-line": {
    backgroundColor: "hsl(var(--primary) / 0.14)",
    boxShadow: "inset 3px 0 0 hsl(var(--primary))",
  },
});

const folioHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword], color: "hsl(var(--primary))", fontWeight: "600" },
  { tag: [tags.string, tags.special(tags.string)], color: "hsl(var(--success))" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "hsl(var(--warning))" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "hsl(var(--muted-foreground))", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className, tags.tagName], color: "hsl(var(--warning))" },
  { tag: [tags.propertyName, tags.attributeName], color: "hsl(var(--foreground))" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "hsl(var(--primary))" },
  { tag: [tags.invalid], color: "hsl(var(--destructive))", textDecoration: "underline" },
]);

export function WorkspaceCodeMirrorEditor({
  filePath,
  value,
  readOnly,
  highlightRange,
  locateTick,
  onChange,
  onSaveShortcut,
}: {
  filePath: string;
  value: string;
  readOnly: boolean;
  highlightRange: LineHighlightRange | null;
  locateTick: number;
  onChange: (nextDocText: string) => void;
  onSaveShortcut: () => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyCompartmentRef = useRef(new Compartment());
  const languageCompartmentRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSaveShortcut);
  const readOnlyRef = useRef(readOnly);
  const initialValueRef = useRef(value);
  const initialHighlightRef = useRef(highlightRange);

  useEffect(() => { onChangeRef.current = onChange; }, [onChange]);
  useEffect(() => { onSaveRef.current = onSaveShortcut; }, [onSaveShortcut]);
  useEffect(() => { readOnlyRef.current = readOnly; }, [readOnly]);
  useEffect(() => { initialValueRef.current = value; }, [value]);
  useEffect(() => { initialHighlightRef.current = highlightRange; }, [highlightRange]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const readOnlyCompartment = readOnlyCompartmentRef.current;
    const languageCompartment = languageCompartmentRef.current;

    // A4: Keep CodeMirror's default LF lineSeparator; CRLF files are re-serialized on save.
    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        bracketMatching(),
        history(),
        syntaxHighlighting(folioHighlightStyle),
        folioEditorTheme,
        highlightLinesField,
        readOnlyCompartment.of([
          EditorState.readOnly.of(readOnlyRef.current),
          EditorView.editable.of(!readOnlyRef.current),
        ]),
        languageCompartment.of([]),
        keymap.of([
          {
            key: "Mod-s",
            run: (view) => {
              if (view.composing || readOnlyRef.current) return false;
              onSaveRef.current();
              return true;
            },
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    if (initialHighlightRef.current) {
      const targetLine = Math.max(1, Math.min(initialHighlightRef.current.start, view.state.doc.lines));
      const pos = view.state.doc.line(targetLine).from;
      view.dispatch({
        effects: [
          setHighlightLinesEffect.of(initialHighlightRef.current),
          EditorView.scrollIntoView(pos, { y: "center" }),
        ],
      });
    }

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Sync external document reloads/file switches without re-mounting CodeMirror.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const normalizedIncoming = value.replace(/\r\n/g, "\n");
    if (view.state.doc.toString() === normalizedIncoming) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: normalizedIncoming },
    });
  }, [value]);

  // Toggle readOnly / editable dynamically.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartmentRef.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  // Load matching language parser dynamically per file path.
  useEffect(() => {
    let cancelled = false;
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: languageCompartmentRef.current.reconfigure([]) });
    void loadCodeMirrorLanguage(filePath).then((ext) => {
      if (cancelled || !viewRef.current) return;
      viewRef.current.dispatch({
        effects: languageCompartmentRef.current.reconfigure(ext ?? []),
      });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [filePath]);

  // Apply and scroll to highlighted lines when locator changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!highlightRange) {
      view.dispatch({ effects: setHighlightLinesEffect.of(null) });
      return;
    }
    const targetLine = Math.max(1, Math.min(highlightRange.start, view.state.doc.lines));
    const pos = view.state.doc.line(targetLine).from;
    view.dispatch({
      effects: [
        setHighlightLinesEffect.of(highlightRange),
        EditorView.scrollIntoView(pos, { y: "center" }),
      ],
    });
  }, [highlightRange, locateTick, filePath]);

  return <div ref={hostRef} className="ws-tools-cm-host" data-readonly={readOnly ? "true" : "false"} />;
}
