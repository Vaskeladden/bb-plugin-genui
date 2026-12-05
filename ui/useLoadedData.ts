// Fetches the files a spec reads with Load(path) and Snippet(path), and the
// images it shows, through the plugin backend, which confines file reads to
// the thread's workspace and thread storage (or for the gallery page to the
// plugin's gallery/ folder) and fetches https images through its
// address-checked proxy (web/lookups.ts), so every surface shows them the
// same way whatever its CSP, and the webLookups setting governs them.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { collectLoads, dataKey, type DataRequest, type LoadedData, type Program } from "../core";
import type { rpcContract } from "../server";
import { persistedStore } from "./reservedHeight";
import type { AssetBytes, ImageLoader, ImageSize, ImageUrl, TextFile } from "./runtime";

/** Where a spec's files come from: a thread's workspace and storage, or the gallery. */
export type FileScope = { readonly threadId: string } | "gallery";

type LoadedImage = { ok: true; dataUrl: string } | { ok: false; error: string; off?: boolean };

interface Loaders {
  data(path: string, raw: boolean | undefined): Promise<LoadedData>;
  image(path: string): Promise<LoadedImage>;
  audio(path: string): Promise<LoadedImage>;
  asset(path: string): Promise<LoadedImage>;
}

/** Stable per thread (or gallery), however the caller builds its scope object. */
function useLoaders(scope: FileScope): Loaders {
  const rpc = useRpc<typeof rpcContract>();
  const threadId = scope === "gallery" ? null : scope.threadId;
  return useMemo(() => {
    const file: Loaders["image"] =
      threadId === null
        ? (path) => rpc.call("gallery_image", { path })
        : (path) => rpc.call("load_image", { threadId, path });
    return {
      data:
        threadId === null
          ? (path, raw) => rpc.call("gallery_data", { path, raw })
          : (path, raw) => rpc.call("load_data", { threadId, path, raw }),
      image: (src) => (/^https:\/\//i.test(src) ? rpc.call("web_image", { url: src }) : file(src)),
      audio:
        threadId === null
          ? (path) => rpc.call("gallery_audio", { path })
          : (path) => rpc.call("load_audio", { threadId, path }),
      asset:
        threadId === null
          ? (path) => rpc.call("gallery_asset", { path })
          : (path) => rpc.call("load_asset", { threadId, path }),
    };
  }, [rpc, threadId]);
}

/**
 * Files already read in this page, by block and request: a block BB's
 * timeline remounts as the user scrolls back renders with them at once,
 * instead of showing loading placeholders and growing under the reader.
 * Per block, like IMAGES: a later reply that reads a file rewritten at the
 * same path reads it afresh, while an old reply keeps what it showed.
 * Failures are not kept, so a file written later still loads; a reload
 * reads afresh.
 */
const LOADED = new Map<string, { readonly loaded: LoadedData; readonly chars: number }>();
const MAX_LOADED = 500;
/** Characters of file content kept, about: each block keeps its own copy of a file. */
const MAX_LOADED_CHARS = 64 * 1024 * 1024;
let loadedChars = 0;

function remember(key: string, loaded: LoadedData): void {
  if (!loaded.ok) return;
  forgetLoaded(key);
  const chars = typeof loaded.value === "string" ? loaded.value.length : (JSON.stringify(loaded.value)?.length ?? 0);
  LOADED.set(key, { loaded, chars });
  loadedChars += chars;
  while (LOADED.size > 1 && (LOADED.size > MAX_LOADED || loadedChars > MAX_LOADED_CHARS)) forgetLoaded(LOADED.keys().next().value!);
}

function forgetLoaded(key: string): void {
  const entry = LOADED.get(key);
  if (entry === undefined) return;
  LOADED.delete(key);
  loadedChars -= entry.chars;
}

function cachedLoad(key: string): LoadedData | undefined {
  return LOADED.get(key)?.loaded;
}

/** Where a block's files and images are kept in this page: its thread (or the gallery) and the block's state key. */
function blockKey(scope: FileScope, block: string | null): string {
  return `${scope === "gallery" ? "gallery" : scope.threadId}|${block ?? ""}`;
}

/**
 * The spec's files keyed by `dataKey`; a request still in flight has no
 * entry. `block` is the block's state key (the gallery shares one), so the
 * block reuses only the copies it read itself.
 */
export function useLoadedData(scope: FileScope, program: Program | null, block: string | null = null): ReadonlyMap<string, LoadedData> {
  const loaders = useLoaders(scope);
  const scopeKey = blockKey(scope, block);
  // Streaming recompiles the program often; refetch only when the requests change.
  const requestsKey = useMemo(() => (program === null ? "[]" : JSON.stringify(collectLoads(program))), [program]);
  const requests = useMemo(() => JSON.parse(requestsKey) as DataRequest[], [requestsKey]);
  // What this block read or failed to read, for the block it was read for:
  // a hook kept for another block (BB reusing the row) starts over.
  const [read, setRead] = useState<{ readonly block: string; readonly data: ReadonlyMap<string, LoadedData> }>(() => ({
    block: scopeKey,
    data: NO_FILES,
  }));
  const own = read.block === scopeKey ? read.data : NO_FILES;
  // Plus the copies this block read before it was mounted again, also for
  // requests that appear after mount (a stored directive's source arriving),
  // so its first frame with them shows them.
  const data = useMemo(() => {
    const found = new Map<string, LoadedData>();
    for (const request of requests) {
      const key = dataKey(request);
      const hit = own.get(key) ?? cachedLoad(`${scopeKey}|${key}`);
      if (hit !== undefined) found.set(key, hit);
    }
    return found;
  }, [requests, own, scopeKey]);

  useEffect(() => {
    const add = (key: string, loaded: LoadedData) =>
      setRead((previous) => ({ block: scopeKey, data: new Map(previous.block === scopeKey ? previous.data : NO_FILES).set(key, loaded) }));
    let live = true;
    for (const request of requests) {
      const key = dataKey(request);
      if (own.has(key)) continue;
      // Kept as this block's own, so the page cache dropping it later changes nothing.
      const hit = data.get(key);
      if (hit !== undefined) {
        add(key, hit);
        continue;
      }
      loaders.data(request.path, request.raw).then(
        (loaded) => {
          remember(`${scopeKey}|${key}`, loaded);
          if (live) add(key, loaded);
        },
        (cause: unknown) => {
          const error = cause instanceof Error ? cause.message : String(cause);
          if (live) add(key, { ok: false, error });
        },
      );
    }
    return () => {
      live = false;
    };
    // `own` and `data` are read only to skip requests already read; re-running
    // on each arrival would refetch the requests still in flight.
  }, [loaders, requests, scopeKey]);

  return data;
}

const NO_FILES: ReadonlyMap<string, LoadedData> = new Map();

/**
 * Images already read in this page, by block and src, as the data URLs the
 * backend returned: a block BB's timeline remounts (scrolled back to, or its
 * thread opened again) shows them on its first frame instead of a
 * placeholder that grows when they arrive, and tabs and re-renders don't
 * refetch them. Per block, so a later reply showing a file rewritten at the
 * same path reads it afresh, while an old reply keeps what it showed.
 * Failures are not kept, so a file written later still loads, nor pictures
 * the browser couldn't decode (`forget`). Bounded by
 * the characters held (a data URL can be several MB), most recently used kept.
 */
const IMAGES = new Map<string, { readonly pending: Promise<ImageUrl>; read: ImageUrl | null }>();
const MAX_IMAGE_CHARS = 64 * 1024 * 1024;
let imageChars = 0;

function trimImages(): void {
  for (const [key, entry] of IMAGES) {
    if (imageChars <= MAX_IMAGE_CHARS || IMAGES.size <= 1) return;
    // Still being read: nothing held yet.
    if (entry.read?.ok !== true) continue;
    IMAGES.delete(key);
    imageChars -= entry.read.url.length;
  }
}

/** Natural sizes pictures decoded at, by block and src, kept across pages (reservedHeight.ts). */
const imageSizes = persistedStore("bb.genui.image-sizes", 1000);

/**
 * Reads images (thread or gallery files, https URLs) as data URLs, once per
 * page for the block `block` (its state key; the gallery shares one), and
 * remembers their natural sizes: with both, an Image remounted in this page
 * shows its picture at once, and one opened on a fresh page holds its final
 * size while the picture is read (see `ImageLoader`).
 */
export function useImageLoader(scope: FileScope, block: string | null = null): ImageLoader {
  const loaders = useLoaders(scope);
  const scopeKey = blockKey(scope, block);
  return useMemo(() => {
    const load = (src: string): Promise<ImageUrl> => {
      const key = `${scopeKey}|${src}`;
      const cached = IMAGES.get(key);
      if (cached !== undefined) {
        // Most recently used last, so the oldest unused image goes first.
        IMAGES.delete(key);
        IMAGES.set(key, cached);
        return cached.pending;
      }
      const pending = loaders.image(src).then(
        (loaded): ImageUrl => (loaded.ok ? { ok: true, url: loaded.dataUrl } : loaded),
        (cause: unknown): ImageUrl => ({ ok: false, error: cause instanceof Error ? cause.message : String(cause) }),
      );
      const entry: { readonly pending: Promise<ImageUrl>; read: ImageUrl | null } = { pending, read: null };
      IMAGES.set(key, entry);
      void pending.then((image) => {
        if (IMAGES.get(key) !== entry) return;
        if (!image.ok) {
          IMAGES.delete(key);
          return;
        }
        entry.read = image;
        imageChars += image.url.length;
        trimImages();
      });
      return pending;
    };
    return Object.assign(load, {
      peek: (src: string) => IMAGES.get(`${scopeKey}|${src}`)?.read ?? null,
      size: (src: string): ImageSize | null => {
        const entry = imageSizes.store().entry(`${scopeKey}|${src}`);
        return entry === null ? null : { width: entry[0], height: entry[1] };
      },
      rememberSize: (src: string, { width, height }: ImageSize) => {
        const key = `${scopeKey}|${src}`;
        const store = imageSizes.store();
        const entry = store.entry(key);
        if (entry !== null && entry[0] === Math.round(width) && entry[1] === Math.round(height)) return;
        store.set(key, width, height);
        imageSizes.save();
      },
      forget: (src: string) => {
        const key = `${scopeKey}|${src}`;
        const entry = IMAGES.get(key);
        if (entry === undefined) return;
        IMAGES.delete(key);
        if (entry.read?.ok === true) imageChars -= entry.read.url.length;
      },
    });
  }, [loaders, scopeKey]);
}

/**
 * Recordings already read in this page, as blob URLs (cheaper for an <audio>
 * to seek than a data URL), by scope and path, so a Transcript BB remounts
 * while the user scrolls plays at once. A few at most: they are large.
 */
const AUDIO = new Map<string, Promise<ImageUrl>>();
const MAX_AUDIO = 6;

/** Reads recordings (thread or gallery files; no web URLs) for `UiRuntime.loadAudio`. */
export function useAudioLoader(scope: FileScope): (src: string) => Promise<ImageUrl> {
  const loaders = useLoaders(scope);
  const scopeKey = scope === "gallery" ? "gallery" : scope.threadId;
  return useCallback(
    (src: string) => {
      const key = `${scopeKey}|${src}`;
      const cached = AUDIO.get(key);
      if (cached !== undefined) return cached;
      const pending = loaders.audio(src).then(
        (loaded): ImageUrl => {
          if (!loaded.ok) return loaded;
          const { bytes, type } = decodeDataUrl(loaded.dataUrl);
          return { ok: true, url: URL.createObjectURL(new Blob([bytes], { type })) };
        },
        (cause: unknown): ImageUrl => ({ ok: false, error: cause instanceof Error ? cause.message : String(cause) }),
      );
      AUDIO.set(key, pending);
      void pending.then((audio) => {
        if (!audio.ok) AUDIO.delete(key);
      });
      if (AUDIO.size > MAX_AUDIO) {
        const [oldestKey, oldest] = AUDIO.entries().next().value!;
        AUDIO.delete(oldestKey);
        void oldest.then((audio) => audio.ok && URL.revokeObjectURL(audio.url));
      }
      return pending;
    },
    [loaders, scopeKey],
  );
}

/** data:<type>;base64,<bytes>, decoded here rather than fetched: BB's CSP may refuse data: fetches. */
function decodeDataUrl(dataUrl: string): { bytes: ArrayBuffer; type: string } {
  const comma = dataUrl.indexOf(",");
  const type = dataUrl.slice(5, dataUrl.indexOf(";"));
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return { bytes: bytes.buffer, type };
}

/**
 * Scene files already read in this page (models, environments, textures),
 * by scope and path, so a Scene that drops its GPU context while scrolled
 * away rebuilds at once when it comes back. A few at most: up to 10 MB each.
 */
const ASSETS = new Map<string, Promise<AssetBytes>>();
const MAX_ASSETS = 12;

/** Reads Scene files (thread or gallery files; no web URLs) for `UiRuntime.loadAsset`. */
export function useAssetLoader(scope: FileScope): (src: string) => Promise<AssetBytes> {
  const loaders = useLoaders(scope);
  const scopeKey = scope === "gallery" ? "gallery" : scope.threadId;
  return useCallback(
    (src: string) => {
      const key = `${scopeKey}|${src}`;
      const cached = ASSETS.get(key);
      if (cached !== undefined) {
        // Most recently used last, so the oldest unused file goes first.
        ASSETS.delete(key);
        ASSETS.set(key, cached);
        return cached;
      }
      const pending = loaders.asset(src).then(
        (loaded): AssetBytes => (loaded.ok ? { ok: true, ...decodeDataUrl(loaded.dataUrl) } : loaded),
        (cause: unknown): AssetBytes => ({ ok: false, error: cause instanceof Error ? cause.message : String(cause) }),
      );
      ASSETS.set(key, pending);
      void pending.then((asset) => {
        if (!asset.ok) ASSETS.delete(key);
      });
      if (ASSETS.size > MAX_ASSETS) ASSETS.delete(ASSETS.keys().next().value!);
      return pending;
    },
    [loaders, scopeKey],
  );
}

/**
 * Reads text files (thread or gallery) for components that show code at a
 * location they found in their data (a stack frame, a finding). Shares the
 * block's cache of raw reads with its Snippets; failures are not kept.
 */
export function useTextLoader(scope: FileScope, block: string | null = null): (path: string) => Promise<TextFile> {
  const loaders = useLoaders(scope);
  const scopeKey = blockKey(scope, block);
  return useCallback(
    async (path: string): Promise<TextFile> => {
      const key = `${scopeKey}|${dataKey({ path, raw: true })}`;
      const read = (loaded: LoadedData): TextFile =>
        !loaded.ok ? loaded : typeof loaded.value === "string" ? { ok: true, text: loaded.value } : { ok: false, error: `${path} is not a text file` };
      const cached = cachedLoad(key);
      if (cached !== undefined) return read(cached);
      try {
        const loaded = await loaders.data(path, true);
        remember(key, loaded);
        return read(loaded);
      } catch (cause) {
        return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
      }
    },
    [loaders, scopeKey],
  );
}
