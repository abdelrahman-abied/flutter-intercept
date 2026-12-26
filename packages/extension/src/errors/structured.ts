/** CONTRACTS §26.2: the data of a `Flutter.Error` event (VM service `Extension` stream) → an error. Pure; the data is untrusted. */
import type { CapturedError } from './console';
import { builtWidget, thrownClass, widgetName, withClass } from './text';

const MAX_NODES = 5000;
/** Per node kept of a stack trace (`parseDartStack` skips longer lines anyway). */
const MAX_STACK_LINES = 200;

interface Node {
  type: string;
  name: string;
  description: string;
  level: string;
  properties: unknown;
  children: unknown;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function nodeOf(v: unknown): Node | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  return { type: str(o.type), name: str(o.name), description: str(o.description), level: str(o.level), properties: o.properties, children: o.children };
}

/**
 * The error in the event's `extensionData`, or undefined when it holds none. At most MAX_NODES nodes are visited, in document
 * order and without recursion, so neither depth nor width can hurt.
 */
export function fromFlutterError(data: unknown): Omit<CapturedError, 'at'> | undefined {
  const root = nodeOf(data);
  if (!root) return undefined;
  let summary: string | undefined;
  let fallback: string | undefined;
  let widget: string | undefined;
  let built: string | undefined;
  let thrown: string | undefined;
  let stack = '';
  let stackNamed = false;

  const todo: unknown[] = [];
  // Reversed, so the next node popped is the first one; only as many as may still be visited.
  let left = MAX_NODES;
  const push = (list: unknown) => {
    if (Array.isArray(list)) for (let i = Math.min(list.length, left) - 1; i >= 0; i--) todo.push(list[i]);
  };
  push(root.children);
  push(root.properties);
  while (todo.length && left-- > 0) {
    const n = nodeOf(todo.pop());
    if (!n) continue;
    if (n.type === 'DiagnosticsStackTrace') {
      // An error can name more stacks ("the ticker was created by"). The error's own one says so.
      const named = n.name.startsWith('When the exception was thrown');
      if (!stack || (named && !stackNamed)) {
        const text = stackText(n);
        if (text) [stack, stackNamed] = [text, named];
      }
      continue;
    }
    if (summary === undefined && (n.type === 'ErrorSummary' || n.level === 'summary') && n.description.trim()) summary = n.description;
    if (n.type === 'ErrorDescription' && n.description.startsWith('The following ')) {
      built ??= builtWidget(n.description);
      thrown ??= thrownClass(n.description);
    } else if (n.type === 'ErrorDescription' && n.description.trim()) fallback ??= n.description;
    if (widget === undefined && n.name.startsWith('The relevant error-causing widget was')) {
      const first = nodeOf(Array.isArray(n.children) ? n.children[0] : undefined) ?? nodeOf(Array.isArray(n.properties) ? n.properties[0] : undefined);
      widget = widgetName(first?.description || n.description);
      continue;
    }
    push(n.children);
    push(n.properties);
  }

  const message = summary ?? fallback;
  if (message === undefined && !stack) return undefined;
  const library = /^Exception caught by (.{1,200})$/i.exec(root.description.slice(0, 300))?.[1].trim();
  widget ??= built;
  return { source: 'flutter', message: message === undefined ? root.description : withClass(thrown, message), stack, ...(library ? { library } : {}), ...(widget ? { widget } : {}) };
}

function stackText(n: Node): string {
  for (const list of [n.properties, n.children]) {
    if (!Array.isArray(list)) continue;
    const lines = list.slice(0, MAX_STACK_LINES).map((x) => nodeOf(x)?.description ?? '');
    if (lines.some((l) => l.startsWith('#'))) return lines.join('\n');
  }
  return '';
}
