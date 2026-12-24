/** T5 Code: the kind of task a message describes, from English and German keywords. */
export type TaskKind =
  | "coding"
  | "debugging"
  | "reasoning"
  | "planning"
  | "review"
  | "writing"
  | "research"
  | "quick"
  | "other";

// English and German keywords; the first matching task wins, so specific ones come first.
const RULES: ReadonlyArray<readonly [TaskKind, RegExp]> = [
  [
    "debugging",
    /\b(bugs?|errors?|fehler|exceptions?|stack ?traces?|traceback|crash\w*|broken|kaputt|debug\w*|fix(es|ing)?|behebe?n?|failing|fails?|schlägt fehl|geht nicht|funktioniert nicht|doesn'?t work|not working)\b/i,
  ],
  [
    "review",
    /\b(review\w*|code ?review|überprüf\w*|prüf\w*|audit\w*|pull request|\bpr\b|feedback zu)\b/i,
  ],
  [
    "planning",
    /\b(plan\w*|roadmap|architect\w*|architektur|konzept\w*|design\w* (a|an|the|ein|eine)|step[- ]by[- ]step|schritt für schritt|strateg\w*)\b/i,
  ],
  [
    "coding",
    /\b(code|coding|implement\w*|programm\w*|function|funktion|class|klasse|refactor\w*|script|component|komponente|endpoint|typescript|javascript|python|rust|java|golang|sql|regex|unit ?tests?|build|compile|kompilier\w*|feature|app)\b/i,
  ],
  [
    "reasoning",
    /\b(why|warum|wieso|weshalb|prove|beweis\w*|math\w*|calculat\w*|berechne\w*|logi[ck]\w*|analy[sz]\w*|reason\w*|think through|durchdenk\w*)\b/i,
  ],
  [
    "research",
    /\b(research\w*|recherch\w*|find out|herausfinden|sources?|quellen|look up|nachschlagen|compare|vergleich\w*|documentation|dokumentation|which is better|was ist besser)\b/i,
  ],
  [
    "writing",
    /\b(write|schreib\w*|e-?mail|essay|letter|brief|translat\w*|übersetz\w*|summar\w*|zusammenfass\w*|blog|readme|text für|formulier\w*|rewrite|umschreib\w*)\b/i,
  ],
];

/** The kind of task a message describes. */
export function classifyTask(prompt: string): TaskKind {
  const text = prompt.trim();
  for (const [task, pattern] of RULES) {
    if (pattern.test(text)) return task;
  }
  const words = text.split(/\s+/).filter(Boolean).length;
  return words > 0 && words <= 12 ? "quick" : "other";
}
