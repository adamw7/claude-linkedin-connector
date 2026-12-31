import vm from 'node:vm';

/** What the script of the upload page uses of an element, and what a test looks at. */
class Element {
  textContent = '';
  value = '';
  hidden = false;
  disabled = false;
  multiple = false;
  files: File[] = [];
  children: Element[] = [];
  private parent: Element | undefined;
  private readonly listeners = new Map<string, () => unknown>();

  append(child: Element): void {
    child.parent = this;
    this.children.push(child);
  }
  replaceChildren(...children: Element[]): void {
    this.children = [];
    for (const child of children) this.append(child);
  }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
  }
  addEventListener(event: string, listener: () => unknown): void {
    this.listeners.set(event, listener);
  }
  /** Resolves once the page is done with it. */
  async emit(event: string): Promise<void> {
    await this.listeners.get(event)?.();
  }
  focus(): void {}
  select(): void {}
}

/** Sends the request with fetch, as Node.js has none of these. */
class Request {
  upload: { onprogress?: (event: { loaded: number; total: number }) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  status = 0;
  responseText = '';
  private url = '';
  private readonly headers: Record<string, string> = {};

  constructor(private readonly base: string) {}
  open(_method: string, path: string): void {
    this.url = new URL(path, this.base).href;
  }
  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }
  send(file: File): void {
    fetch(this.url, { method: 'POST', headers: this.headers, body: file })
      .then(async (response) => {
        this.status = response.status;
        this.responseText = await response.text();
        this.onload?.();
      })
      .catch(() => this.onerror?.());
  }
}

/** Opens the upload page `link` leads to, and runs its script as a browser does. */
export async function openUploadPage(link: string) {
  const html = await (await fetch(link)).text();
  const elements = Object.fromEntries(['files', 'list', 'done', 'codes', 'copy', 'note'].map((id) => [id, new Element()])) as Record<'files' | 'list' | 'done' | 'codes' | 'copy' | 'note', Element>;
  const { files, list, done, codes, copy, note } = elements;
  files.multiple = /<input type="file" id="files"[^>]* multiple>/.test(html);
  done.hidden = true;
  const clipboard: string[] = [];
  vm.runInNewContext(/<script nonce="[^"]+">([^]*)<\/script>/.exec(html)![1]!, {
    document: { getElementById: (id: keyof typeof elements) => elements[id], createElement: () => new Element() },
    location: new URL(link),
    navigator: { clipboard: { writeText: async (text: string) => void clipboard.push(text) } },
    XMLHttpRequest: function () {
      return new Request(link);
    },
  });
  return {
    clipboard,
    /** Has the user choose these files, by name and content, and waits until the page has sent them. */
    async choose(...chosen: Array<[name: string, content: Buffer]>): Promise<void> {
      files.files = chosen.map(([name, content]) => new File([new Uint8Array(content)], name));
      await files.emit('change');
    },
    copy: () => copy.emit('click'),
    /** What the page shows. */
    shown: () => ({ lines: list.children.map(({ textContent }) => textContent), codes: done.hidden ? undefined : codes.value.split('\n').map((code) => code.split('/')[4]), note: note.textContent }),
  };
}
