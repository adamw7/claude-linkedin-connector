import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { escapeHtml, page, type PageOutcome } from '../html.js';
import { type UploadKind, UPLOADS } from '../mcp/upload-page.js';
import { en, WORDINGS, wordingFor } from '../mcp/wording/index.js';
import type { Capability, PageWording, Wording } from '../mcp/wording/types.js';
import type { OAuthClient } from './clients.js';

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // Not `no-referrer`: browsers then send `Origin: null` on the consent form's POST.
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

/** The words for whoever opens a page: in the `configured` language or else the one their browser asks for, as nobody is signed in yet. */
export function pageWords(req: Request, configured: string | undefined): Wording {
  return wordingFor(configured ?? (req.acceptsLanguages(Object.keys(WORDINGS)) || undefined));
}
/** The two letters HTML has for the language of these words. */
const codeOf = ({ language }: Wording): string => language.slice(0, 2);

interface PageExtras {
  outcome?: PageOutcome;
  headers?: Record<string, string>;
  words?: Wording;
}

export function sendPage(res: Response, status: number, title: string, body: string, { outcome, headers, words = en }: PageExtras = {}): void {
  res.status(status).set({ ...SECURITY_HEADERS, ...headers }).type('html').send(page(title, body, outcome, codeOf(words)));
}

/** Turns down a request made in a browser. */
export function sendErrorPage(res: Response, words: Wording, problem: keyof PageWording['problems']): void {
  const [title, detail] = words.pages.problems[problem];
  sendPage(res, 400, title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>`, { outcome: 'problem', words });
}

export interface ConsentPageInput {
  words: Wording;
  client: OAuthClient;
  redirectUri: string;
  consent: string;
  csrf: string;
  capabilities: Capability[];
}

export function sendConsentPage(res: Response, { words, client, redirectUri, consent, csrf, capabilities }: ConsentPageInput): void {
  const { pages } = words;
  const redirect = new URL(redirectUri);
  const clientHost = client.kind === 'metadata-document' ? new URL(client.clientId).host : undefined;
  const name = client.clientName ?? clientHost ?? pages.anApplication;
  const loopback = redirect.protocol === 'http:';
  // The words themselves need no escaping: only what goes into them is somebody else's.
  const body = `
<h1>${pages.connect(escapeHtml(name))}</h1>
<p>${pages.wants(`<strong>${escapeHtml(name)}</strong>${clientHost && client.clientName ? ` (${escapeHtml(clientHost)})` : ''}`)}</p>
<ul role="list">${capabilities.map((capability) => `<li>${pages.capabilities[capability]}</li>`).join('')}</ul>
<p>${pages.signInNext(`<strong>${escapeHtml(redirect.host)}</strong>`)}</p>
${loopback ? `<p class="warning">${pages.onThisComputer}</p>` : ''}
<form method="post" action="/authorize">
  <input type="hidden" name="consent" value="${escapeHtml(consent)}">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <div class="actions">
    <button type="submit" name="decision" value="deny">${pages.cancel}</button>
    <button class="primary" type="submit" name="decision" value="approve" autofocus>${pages.toLinkedIn}</button>
  </div>
</form>`;
  sendPage(res, 200, pages.connect(name), body, { words });
}

/** What the upload page does: it sends each file on its own, as they are, with the ticket that follows the # in the address. */
const UPLOAD_SCRIPT = `
const [input, list, done, codes, copy, note] = ['files', 'list', 'done', 'codes', 'copy', 'note'].map((id) => document.getElementById(id));
const ticket = location.hash.slice(1);
const receipts = [];
const failures = [];
const line = (text) => {
  const item = document.createElement('p');
  item.textContent = text;
  list.append(item);
  return item;
};
const send = (file, say) => new Promise((resolve) => {
  const request = new XMLHttpRequest();
  request.open('POST', '/upload');
  request.setRequestHeader('X-Upload-Ticket', ticket);
  request.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
  request.setRequestHeader('Content-Type', 'application/octet-stream');
  request.upload.onprogress = ({ loaded, total }) => say(loaded < total ? Math.floor((loaded / total) * 100) + ' %' : texts.passingOn);
  request.onerror = () => resolve({ reason: 'connectionLost' });
  request.onload = () => {
    try { resolve(JSON.parse(request.responseText)); } catch { resolve({ reason: 'refused', detail: request.status }); }
  };
  request.send(file);
});
input.addEventListener('change', async () => {
  const files = [...input.files];
  input.disabled = true;
  // The user has chosen again since.
  for (const item of failures.splice(0)) item.remove();
  for (const file of files) {
    const item = line(file.name + ': ' + texts.waiting);
    const show = (text) => { item.textContent = text; };
    const say = (text) => show(file.name + ': ' + text);
    const { receipt, reason, detail, error, error_description } = await send(file, say);
    if (receipt) {
      say(texts.uploaded);
      // Where there can be only one, it takes the place of the one before.
      if (!input.multiple) {
        receipts.length = 0;
        list.replaceChildren(item);
      }
      receipts.push(receipt);
      continue;
    }
    failures.push(item);
    if (reason) say(texts[reason].replace('{}', detail));
    // What the server says of a file in English starts with its name.
    else if (error[0] === '"') show(texts.cantUse ? file.name + ': ' + texts.cantUse + ' ' + error : error);
    else say(error_description || error);
  }
  input.value = '';
  input.disabled = false;
  const all = receipts.join('\\n');
  if (all === codes.value) return;
  codes.value = all;
  note.textContent = '';
  done.hidden = false;
  copy.focus();
});
copy.addEventListener('click', async () => {
  codes.select();
  try { await navigator.clipboard.writeText(codes.value); } catch { document.execCommand('copy'); }
  note.textContent = texts.copied;
});
if (!ticket) { input.disabled = true; line(texts.incomplete); }
`;

/** The page where the user uploads files for a post. It says nothing about them or their account, as anyone can open it: only the ticket in the link lets them upload. */
export function sendUploadPage(res: Response, words: Wording, { kind, count }: { kind: UploadKind; count: number }): void {
  const { accept } = UPLOADS[kind];
  const { title, heading, goesTo, notPublished, noScript, choose, copyThis, toPaste, copy, refused, tooLarge, ...said } = words.pages.upload;
  const nonce = randomBytes(16).toString('base64');
  const several = count > 1;
  const what = kind === 'image' && several ? 'images' : kind;
  // What the script says, in which it fills in the details. Within a script, only a < could end it.
  const texts = JSON.stringify({ ...said, refused: refused('{}'), tooLarge: tooLarge('{}') }).replaceAll('<', '\\u003c');
  const body = `
<h1>${heading[what]}</h1>
<p>${goesTo[several ? 1 : 0]} <strong>${notPublished}</strong></p>
<noscript><p class="warning">${noScript}</p></noscript>
<p><input type="file" id="files" accept="${accept}" aria-label="${escapeHtml(choose[what])}"${several ? ' multiple' : ''}></p>
<div id="list" role="status"></div>
<div id="done" hidden>
  <p>${copyThis}</p>
  <textarea class="address" id="codes" rows="4" readonly aria-label="${escapeHtml(toPaste)}"></textarea>
  <div class="actions"><button class="primary" type="button" id="copy">${copy}</button></div>
  <p id="note" role="status"></p>
</div>
<script nonce="${nonce}">
const texts = ${texts};${UPLOAD_SCRIPT}</script>`;
  const policy = `${SECURITY_HEADERS['Content-Security-Policy']}; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'`;
  sendPage(res, 200, title, body, { headers: { 'Content-Security-Policy': policy }, words });
}
