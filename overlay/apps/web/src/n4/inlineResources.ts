type Load = (url: string) => Promise<Blob>;

// Inlined bytes grow by a third and are held as text, so a page of huge videos must stay out.
const MAX_INLINE_BYTES = 64 * 1024 * 1024;
const MAX_IMPORT_DEPTH = 4;
const CSS_URL =
  /@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?([^;]*);|url\(\s*(["']?)([^"')]+)\4\s*\)/g;

const dataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("could not read a file"));
    reader.readAsDataURL(blob);
  });

/**
 * Puts the files an HTML page loads from beside itself into the page, for a frame that can't reach
 * its server. Only files under the page's own signed folder are read; other URLs stay as they are,
 * and so does a file that fails to load.
 */
export async function inlineResources(html: string, pageUrl: string, load: Load): Promise<string> {
  const folder = new URL(".", pageUrl).href;
  const page = new DOMParser().parseFromString(html, "text/html");
  const declaredBase = page.querySelector("base[href]")?.getAttribute("href") ?? "";
  const base = URL.canParse(declaredBase, pageUrl) ? new URL(declaredBase, pageUrl).href : pageUrl;
  let budget = MAX_INLINE_BYTES;
  let changed = false;
  const blobs = new Map<string, Promise<Blob | undefined>>();

  const read = (reference: string, from: string): Promise<Blob | undefined> => {
    if (reference.startsWith("#") || !URL.canParse(reference, from)) {
      return Promise.resolve(undefined);
    }
    const url = new URL(reference, from);
    url.hash = "";
    if (!url.href.startsWith(folder)) return Promise.resolve(undefined);
    let blob = blobs.get(url.href);
    if (blob === undefined) {
      blob = load(url.href).then(
        (loaded) => {
          if (loaded.size > budget) return undefined;
          budget -= loaded.size;
          return loaded;
        },
        () => undefined,
      );
      blobs.set(url.href, blob);
    }
    return blob;
  };
  const embedded = async (reference: string, from: string): Promise<string | undefined> => {
    const blob = await read(reference, from);
    if (blob === undefined) return undefined;
    changed = true;
    // An SVG sprite's fragment picks the image.
    return (await dataUrl(blob)) + new URL(reference, from).hash;
  };
  const styles = async (css: string, from: string, depth: number): Promise<string> => {
    const parts = await Promise.all(
      [...css.matchAll(CSS_URL)].map(async (match) => {
        const [whole, , imported, conditions, , file] = match;
        if (imported === undefined) {
          const url = await embedded(file!, from);
          return url === undefined ? whole : `url("${url}")`;
        }
        const sheet = depth < MAX_IMPORT_DEPTH ? await read(imported, from) : undefined;
        if (sheet === undefined) return whole;
        changed = true;
        const text = await styles(await sheet.text(), new URL(imported, from).href, depth + 1);
        const url = await dataUrl(new Blob([text], { type: "text/css" }));
        return `@import url("${url}")${conditions ?? ""};`;
      }),
    );
    return css.replace(CSS_URL, () => parts.shift()!);
  };

  await Promise.all([
    ...[...page.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]')].map(
      async (link) => {
        const href = link.getAttribute("href")!;
        const sheet = await read(href, base);
        if (sheet === undefined) return;
        changed = true;
        const css = await styles(await sheet.text(), new URL(href, base).href, 0);
        link.setAttribute("href", await dataUrl(new Blob([css], { type: "text/css" })));
        link.removeAttribute("integrity");
      },
    ),
    ...[...page.querySelectorAll("style")].map(async (style) => {
      style.textContent = await styles(style.textContent, base, 0);
    }),
    ...[...page.querySelectorAll("[style]")].map(async (element) => {
      const before = element.getAttribute("style")!;
      const after = await styles(before, base, 0);
      if (after !== before) element.setAttribute("style", after);
    }),
    ...(
      [
        ["script[src]", "src"],
        ["img[src]", "src"],
        ["source[src]", "src"],
        ["video[src]", "src"],
        ["audio[src]", "src"],
        ["track[src]", "src"],
        ["input[src]", "src"],
        ["video[poster]", "poster"],
        ["image[href]", "href"],
      ] as const
    ).flatMap(([selector, attribute]) =>
      [...page.querySelectorAll(selector)].map(async (element) => {
        const url = await embedded(element.getAttribute(attribute)!, base);
        if (url === undefined) return;
        element.setAttribute(attribute, url);
        // The browser would pick a candidate it can't load over the inlined file.
        element.removeAttribute("srcset");
      }),
    ),
  ]);
  if (!changed) return html;
  return `<!doctype html>${page.documentElement.outerHTML}`;
}
