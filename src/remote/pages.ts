import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { escapeHtml, page, type PageOutcome } from '../html.js';
import { type UploadKind, UPLOADS } from '../mcp/upload-page.js';
import type { OAuthClient } from './clients.js';

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // Not `no-referrer`: browsers then send `Origin: null` on the consent form's POST.
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

export function sendPage(res: Response, status: number, title: string, body: string, outcome?: PageOutcome, headers: Record<string, string> = {}): void {
  res.status(status).set({ ...SECURITY_HEADERS, ...headers }).type('html').send(page(title, body, outcome));
}

/** Turns down a request made in a browser. */
export function sendErrorPage(res: Response, title: string, detail: string): void {
  sendPage(res, 400, title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>`, 'problem');
}

export interface ConsentPageInput {
  client: OAuthClient;
  redirectUri: string;
  consent: string;
  csrf: string;
  capabilities: string[];
}

export function sendConsentPage(res: Response, input: ConsentPageInput): void {
  const redirect = new URL(input.redirectUri);
  const clientHost = input.client.kind === 'metadata-document' ? new URL(input.client.clientId).host : undefined;
  const name = input.client.clientName ?? clientHost ?? 'An application';
  const loopback = redirect.protocol === 'http:';
  const body = `
<h1>Connect LinkedIn to ${escapeHtml(name)}</h1>
<p><strong>${escapeHtml(name)}</strong>${clientHost && input.client.clientName ? ` (${escapeHtml(clientHost)})` : ''} wants to use your LinkedIn account through this connector. It will be able to:</p>
<ul role="list">${input.capabilities.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
<p>LinkedIn will ask you to sign in and approve access, then send you back to <strong>${escapeHtml(redirect.host)}</strong>.</p>
${
  loopback
    ? '<p class="warning">This application receives the result on your own computer (localhost). Only continue if you started this connection yourself just now.</p>'
    : ''
}
<form method="post" action="/authorize">
  <input type="hidden" name="consent" value="${escapeHtml(input.consent)}">
  <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
  <div class="actions">
    <button type="submit" name="decision" value="deny">Cancel</button>
    <button class="primary" type="submit" name="decision" value="approve" autofocus>Continue to LinkedIn</button>
  </div>
</form>`;
  sendPage(res, 200, `Connect LinkedIn to ${name}`, body);
}

/** What the upload page does: it sends each file on its own, as they are, with the ticket that follows the # in the address. */
const UPLOAD_SCRIPT = `
const [input, list, done, codes, copy, note] = ['files', 'list', 'done', 'codes', 'copy', 'note'].map((id) => document.getElementById(id));
const ticket = location.hash.slice(1);
const receipts = [];
const line = () => {
  const item = document.createElement('p');
  list.append(item);
  return (text) => { item.textContent = text; };
};
const send = (file, say) => new Promise((resolve) => {
  const request = new XMLHttpRequest();
  request.open('POST', '/upload');
  request.setRequestHeader('X-Upload-Ticket', ticket);
  request.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
  request.setRequestHeader('Content-Type', 'application/octet-stream');
  request.upload.onprogress = ({ loaded, total }) => say(loaded < total ? Math.floor((loaded / total) * 100) + ' %' : 'passing it on to LinkedIn …');
  request.onerror = () => resolve({ error: 'the connection was lost. Choose it again.' });
  request.onload = () => {
    try { resolve(JSON.parse(request.responseText)); } catch { resolve({ error: 'it was refused (HTTP ' + request.status + '). It may be too large.' }); }
  };
  request.send(file);
});
input.addEventListener('change', async () => {
  const files = [...input.files];
  input.disabled = true;
  for (const file of files) {
    const show = line();
    const say = (text) => show(file.name + ': ' + text);
    say('waiting …');
    const { receipt, error, error_description } = await send(file, say);
    // The server's messages about a file start with its name.
    if (receipt) say('uploaded');
    else if (error[0] === '"') show(error);
    else say(error_description || error);
    if (receipt) receipts.push(receipt);
  }
  input.value = '';
  input.disabled = false;
  if (receipts.length === 0) return;
  codes.value = receipts.join('\\n');
  done.hidden = false;
  copy.focus();
});
copy.addEventListener('click', async () => {
  codes.select();
  try { await navigator.clipboard.writeText(codes.value); } catch { document.execCommand('copy'); }
  note.textContent = 'Copied. Now go back to Claude and paste it.';
});
if (!ticket) { input.disabled = true; line()('This link is not complete. Ask Claude for a new one, and open it as it is.'); }
`;

/** The page where the user uploads files for a post. It says nothing about them or their account, as anyone can open it: only the ticket in the link lets them upload. */
export function sendUploadPage(res: Response, { kind, count }: { kind: UploadKind; count: number }): void {
  const { noun, accept } = UPLOADS[kind];
  const nonce = randomBytes(16).toString('base64');
  const several = count > 1;
  const body = `
<h1>Upload ${several ? `${noun}s` : `${noun === 'image' ? 'an' : 'a'} ${noun}`} for your LinkedIn post</h1>
<p>${several ? 'They go' : 'It goes'} to your LinkedIn account, ready for the post. <strong>Nothing is published</strong> until you say so in Claude.</p>
<noscript><p class="warning">This page needs JavaScript. Turn it on, or give Claude a link to the file instead.</p></noscript>
<p><input type="file" id="files" accept="${accept}" aria-label="Choose ${several ? `${noun}s` : `the ${noun}`}"${several ? ' multiple' : ''}></p>
<div id="list" role="status"></div>
<div id="done" hidden>
  <p>Copy this and paste it into your chat with Claude:</p>
  <textarea class="address" id="codes" rows="4" readonly aria-label="What to paste into Claude"></textarea>
  <div class="actions"><button class="primary" type="button" id="copy">Copy</button></div>
  <p id="note" role="status"></p>
</div>
<script nonce="${nonce}">${UPLOAD_SCRIPT}</script>`;
  const policy = `${SECURITY_HEADERS['Content-Security-Policy']}; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'`;
  sendPage(res, 200, 'Upload for your LinkedIn post', body, undefined, { 'Content-Security-Policy': policy });
}
