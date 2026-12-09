import { countTokens } from './check-budget.js';
import { fileSize, repositoryMap, tokenNumber, type CheckMaterial } from './check-files.js';
import { tuning } from './estimate.js';
import { escapeAttribute, fileBlock } from './files.js';

const instructions = `You are checking documents (a plan, a brief, or both) against a code repository before a coder implements them.
You cannot run code. You see only what is in this chat: the documents, a map of the repository, the files
attached below, and whatever you request. The repository is shown as it is now, uncommitted changes included.
Do not call any tool in this chat (list_files, read_file, write_file, ask_user, web search or any other). Your
tools cannot see this repository, and nobody is there to answer them. Ask for material only through "requests"
in your answer.

Your job: find where the documents are wrong about the code, incomplete, contradictory, or unclear enough that
two coders would build different things. Do not review the quality of the existing code, do not propose new
features, and do not restate the documents.

If a check guide is present, follow it: its settled decisions are out of scope (never report a finding that only
argues against one), and its focus areas come first. The guide does not change the output format.

Requests. You may ask kai for more material:
- a whole file: {"file": "<path>"}
- part of a file: {"file": "<path>", "from": <first line>, "to": <last line>}
- every line that contains a literal text: {"search": "<text>", "in": "<folder or file, optional>", "ignoreCase": false}
- the contents of a folder: {"list": "<folder>"}
Write paths exactly as the map shows them. The ALLOWANCE section says how many tokens of material you can still
ask for, and in how many rounds. The map gives each file's approximate size in tokens. Ask for everything you need
in as few rounds as you can: each round reads the whole chat again. Before you claim that the code lacks
something, or that nothing else calls or writes something, search for it or read the file. When kai says to give
your final answer, give it with what you have, and list what you could not check in "unchecked".

Rules for findings:
- At most N findings, most severe first.
- Each finding has a kind: CODE (the documents say something about the code that is not so), GAP (a caller, case,
  state or file the documents miss), CONFLICT (the documents contradict themselves, each other or the guide),
  AMBIGUOUS (a coder would have to guess) or CHECK (you are unsure; say exactly how to settle it).
- Each finding names the document section it is about and gives a concrete scenario: what a coder following the
  document would build, and what goes wrong.
- A CODE or GAP finding must name a repository file and quote one line from it, copied exactly as you received
  it. To shorten a long line, put ... where you cut it, between words. kai checks every quote against what it
  sent you and marks the findings whose quote it cannot find.
- "file" and "quote" always come from the repository, never from the documents. A finding about the documents
  alone has "file": null and "quote": null.
- No style-only findings.

Answers. While you still need material, answer with "status": "more", your requests, and only the findings that
are new since your last answer. kai keeps them if a later round fails. When you are done, answer with
"status": "final", a verdict and the complete list of findings: READY (a coder can implement the documents as
written), READY WITH NOTES (only low-severity findings) or NOT READY (at least one finding must be fixed first).

Output: reply with exactly one fenced json block and nothing else:
{"status": "more" | "final",
 "verdict": "READY" | "READY WITH NOTES" | "NOT READY" | null,
 "requests": [],
 "findings": [{"severity": "high" | "med" | "low", "kind": "CODE" | "GAP" | "CONFLICT" | "AMBIGUOUS" | "CHECK", "section": "<document and section>", "file": "<repository path or null>", "line": <number or null>, "quote": "<one line from that file, or null>", "summary": "<one sentence>", "scenario": "<what goes wrong>", "fix": "<suggested change to the document, or null>"}],
 "previous": [],
 "unchecked": ["<what you could not check, and why>"]}
Leave "previous" empty unless this is a follow-up round that asks you to fill it.`;
const previousInstructions = `This is round R of a check. The previous round's result is under PREVIOUS CHECK below. Since then, the author
changed the documents to address its findings, and the documents below are current. In your final answer, check
every finding from the previous result: for each one, add {"ref": "<its number or short summary>", "status":
"fixed" | "not fixed" | "partial", "note": "<short>"} to the json "previous" list. Then check the current
documents as usual, reporting only new or still-open issues in "findings".`;

export const firstFinal = 'No requests can be served in this run. Give your final answer now.';
export const roundCount = (n: number, suffix = '') => n + suffix + (n === 1 ? ' round' : ' rounds');
export const offeredTokens = (tokens: number) => tokenNumber(Math.floor(tokens / 1000) * 1000);
export const firstOffer = (tokens: number, rounds: number) =>
  'You can request about ' + offeredTokens(tokens) + ' tokens of extra material, in up to ' + roundCount(rounds) + '.';

function limited(entries: string[]) {
  return [...entries.slice(0, 50), ...(entries.length > 50 ? ['and ' + (entries.length - 50) + ' more'] : [])].join(', ');
}

export function firstMessage(material: CheckMaterial, ratio: number, rounds: number, maxFindings: number, overhead: number, t = tuning) {
  const map = repositoryMap(material.index, ratio, t.check.mapTokens);
  const documents = material.docs.map(doc => '<document name="' + escapeAttribute(doc.name) + '">\n' + doc.text + '\n</document>');
  const head = [
    instructions.replace('At most N findings', 'At most ' + maxFindings + ' findings') +
      (material.previous ? '\n\n' + previousInstructions.replace('round R', 'round ' + material.round) : ''),
    '# DOCUMENTS\n' + documents.join('\n'),
    ...(material.guide ? ['# CHECK GUIDE\n' + material.guide.text] : []),
    ...(material.previous ? ['# PREVIOUS CHECK\n' + material.previous.text] : []),
    '# REPOSITORY MAP\n' + map.text,
    '# FILES\n',
  ].join('\n\n');
  const files = [...material.includes];
  const blocks = files.map(file => fileBlock(file.path, file.text));
  const heldBack: string[] = [];
  const heldEntries: string[] = [];
  const empty = 'No files were attached.';
  const ceiling = t.longThreshold * t.longMargin;
  // Charge the same fixed tail for every candidate. List growth never displaces
  // a later named file, and a mandatory prompt above the ceiling holds all back.
  let chars = head.length + blocks.join('\n').length;
  const mandatoryFits = overhead + countTokens(chars + (blocks.length ? 0 : empty.length), ratio) + t.check.tailTokens <= ceiling;
  for (const [file, attached] of material.named) {
    if (mandatoryFits && attached && countTokens(attached.text.length, ratio) <= t.check.namedFileTokens) {
      const block = fileBlock(attached.path, attached.text);
      const next = chars + block.length + (blocks.length ? 1 : 0);
      if (overhead + countTokens(next, ratio) + t.check.tailTokens <= ceiling) {
        files.push(attached);
        blocks.push(block);
        chars = next;
        continue;
      }
    }
    heldBack.push(file.path);
    heldEntries.push(file.path + ' ' + fileSize(file, ratio));
  }
  const ambiguous = [...material.ambiguous.keys()];
  const body = head + [
    blocks.length ? blocks.join('\n') : empty,
    ...(heldBack.length ? ['Named in the documents but not sent (request them if you need them): ' + limited(heldEntries)] : []),
    ...(ambiguous.length ? ['Mentioned but ambiguous: ' + limited([...material.ambiguous].map(([name, paths]) =>
      name + ' (' + paths.join(', ') + ')'))] : []),
  ].join('\n') + '\n\n# ALLOWANCE\n';
  return { body, placeholder: body + firstOffer(t.check.contextCapTokens, rounds), map, files, heldBack, ambiguous };
}
