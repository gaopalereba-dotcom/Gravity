import "dotenv/config";
import express from "express";
import fs from "fs";
import http from "http";
import dns from "node:dns/promises";
import net from "node:net";
import path from "path";
import { Readable } from "node:stream";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isProduction = process.env.NODE_ENV === "production";
const portArgIdx = process.argv.indexOf("--port");
const cliPort =
  portArgIdx !== -1 && process.argv[portArgIdx + 1]
    ? Number(process.argv[portArgIdx + 1])
    : NaN;
const PORT = Number.isFinite(cliPort)
  ? cliPort
  : isProduction
    ? Number(process.env.PORT || 3000)
    : 3000;

const app = express();
app.use(express.json({ limit: "2mb" }));

const AUDIO_EXT_RE = /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|webm)(\?[^#]*)?(#.*)?$/i;
const PLAYLIST_EXT_RE = /\.(m3u8?|pls)(\?[^#]*)?(#.*)?$/i;
const CSV_EXT_RE = /\.(csv|tsv)(\?[^#]*)?(#.*)?$/i;
const AUDIO_QUERY_RE = /[?&](?:file|audio|stream|track|src|url|format)=[^&#]*\.(?:mp3|wav|ogg|oga|m4a|aac|flac|opus|webm)\b/i;

function looksLikeAudioUrl(raw: string): boolean {
  const s = String(raw || "").trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return AUDIO_EXT_RE.test(u.pathname) || AUDIO_EXT_RE.test(u.href) || AUDIO_QUERY_RE.test(u.search);
  } catch {
    return AUDIO_EXT_RE.test(s) || AUDIO_QUERY_RE.test(s);
  }
}

function normalizeUrlInput(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^\/\//.test(trimmed)) return `https:${trimmed}`;
  if (/^([a-z0-9-]+\.)+[a-z]{2,}([/:?#]|$)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function inferAudioMimeFromUrl(raw: string): string {
  const lower = String(raw || "").toLowerCase();
  if (/\.mp3(\?|$|#)/.test(lower)) return "audio/mpeg";
  if (/\.wav(\?|$|#)/.test(lower)) return "audio/wav";
  if (/\.og[ga](\?|$|#)/.test(lower)) return "audio/ogg";
  if (/\.m4a(\?|$|#)/.test(lower)) return "audio/mp4";
  if (/\.aac(\?|$|#)/.test(lower)) return "audio/aac";
  if (/\.flac(\?|$|#)/.test(lower)) return "audio/flac";
  if (/\.opus(\?|$|#)/.test(lower)) return "audio/opus";
  if (/\.webm(\?|$|#)/.test(lower)) return "audio/webm";
  if (/\.m3u8?(\?|$|#)/.test(lower)) return "application/vnd.apple.mpegurl";
  return "audio/mpeg";
}

function isPrivateIpAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (!normalized) return true;
  if (normalized === "::1" || normalized === "::" || normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) {
    return true;
  }
  const v4 = normalized.startsWith("::ffff:") ? normalized.slice(7) : normalized;
  if (!net.isIPv4(v4)) return false;
  const parts = v4.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(normalizeUrlInput(rawUrl));
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
    throw new Error("Private or local hostnames are not allowed.");
  }
  if (net.isIP(host) && isPrivateIpAddress(host)) {
    throw new Error("Private IP addresses are not allowed.");
  }
  try {
    const records = await dns.lookup(host, { all: true });
    if (!records.length || records.some((r) => isPrivateIpAddress(r.address))) {
      throw new Error("Destination resolves to a non-public address.");
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("non-public")) throw err;
    throw new Error("Unable to resolve public host.");
  }
  return parsed;
}

async function fetchSafePublic(
  initialUrl: string,
  init: RequestInit = {},
  maxRedirects = 5
): Promise<{ resp: globalThis.Response; finalUrl: URL }> {
  let currentUrl = await assertSafePublicUrl(initialUrl);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const resp = await fetch(currentUrl.href, {
      ...init,
      redirect: "manual",
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      await resp.body?.cancel();
      if (!loc) {
        return { resp, finalUrl: currentUrl };
      }
      const nextHref = new URL(loc, currentUrl).href;
      currentUrl = await assertSafePublicUrl(nextHref);
      continue;
    }
    return { resp, finalUrl: currentUrl };
  }
  throw new Error("Too many redirects while fetching URL.");
}

function inferGenreFromText(text: string): string {
  const s = String(text || "").toLowerCase();
  if (/\bamapiano\b|\blog drum\b/.test(s)) return "Amapiano";
  if (/\bafrobeats?\b|\bafropop\b|\bhighlife\b/.test(s)) return "Afrobeat";
  if (/\bdeep house\b|\btech house\b|\bhouse\b/.test(s)) return "House";
  if (/\btechno\b|\btrance\b|\bedm\b|\belectro\b|\belectronic\b|\bsynthwave\b|\bdnb\b|\bdrum\s*(and|&|n)\s*bass\b|\bdubstep\b/.test(s)) return "Electronic";
  if (/\bhip[\s-]?hop\b|\brap\b|\btrap\b|\bdrill\b|\bboom bap\b/.test(s)) return "Hip-Hop";
  if (/\br&b\b|\brnb\b|\bsoul\b|\bneo[\s-]?soul\b|\bfunk\b/.test(s)) return "R&B / Soul";
  if (/\bambient\b|\bchill\b|\blo[\s-]?fi\b|\blofi\b|\bdowntempo\b|\bmeditation\b/.test(s)) return "Ambient";
  if (/\bjazz\b|\bbebop\b|\bswing\b|\bblues\b/.test(s)) return "Jazz & Blues";
  if (/\brock\b|\bindie\b|\bpunk\b|\bmetal\b|\balternative\b|\bgrunge\b/.test(s)) return "Rock";
  if (/\bclassical\b|\borchestra\b|\bpiano\b|\bviolin\b|\bsonata\b|\bsymphony\b/.test(s)) return "Classical";
  if (/\bpop\b|\bdance\b|\bdisco\b/.test(s)) return "Pop";
  if (/\bgospel\b|\bchristian\b|\bworship\b/.test(s)) return "Gospel";
  if (/\breggae\b|\bdancehall\b|\bdub\b/.test(s)) return "Reggae";
  if (/\bcountry\b|\bfolk\b|\bacoustic\b/.test(s)) return "Folk & Acoustic";
  return "General";
}

function inferYearFromText(text: string): string {
  const m = String(text || "").match(/\b(19[5-9]\d|20[0-3]\d)\b/);
  return m ? m[1] : "";
}

function cleanTitleFromUrl(u: URL): { title: string; artist: string; format: string } {
  const leaf = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "Audio Track");
  const extMatch = leaf.match(/\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|webm|csv)$/i);
  const format = extMatch ? extMatch[1].toUpperCase() : "AUDIO";
  const base = leaf.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim() || u.hostname;
  if (base.includes(" - ")) {
    const parts = base.split(" - ");
    return {
      artist: parts[0].trim() || u.hostname,
      title: parts.slice(1).join(" - ").trim() || base,
      format,
    };
  }
  return { title: base, artist: u.hostname, format };
}

function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const src = csvText.replace(/^\uFEFF/, "");

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

interface ExtractedMusicItem {
  title: string;
  artist: string;
  genre: string;
  releaseYear: string;
  album: string;
  audioUrl: string;
  linkUrl: string;
  source: string;
  format: string;
  duration: string;
  albumArtUrl?: string;
  playable: boolean;
}

function normalizeCsvToItems(csvText: string, originSource: string): ExtractedMusicItem[] {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const findCol = (aliases: string[]): number =>
    headers.findIndex((h) => aliases.some((a) => h === a || h.includes(a)));

  const iTitle = findCol(["title", "track", "song", "name"]);
  const iArtist = findCol(["artist", "author", "creator", "musician", "performer"]);
  const iGenre = findCol(["genre", "style", "category", "mood"]);
  const iYear = findCol(["releaseyear", "release", "year", "date", "published"]);
  const iAlbum = findCol(["album", "ep", "collection", "project"]);
  const iAudio = findCol(["audiourl", "audio", "mp3", "stream", "fileurl", "media"]);
  const iLink = findCol(["linkurl", "sourceurl", "url", "link", "href"]);
  const iDur = findCol(["duration", "length", "time"]);
  const iFormat = findCol(["format", "type", "ext"]);
  const iArt = findCol(["art", "cover", "image", "thumb"]);

  const items: ExtractedMusicItem[] = [];
  for (let r = 1; r < rows.length && items.length < 250; r += 1) {
    const cols = rows[r];
    const title = (iTitle >= 0 ? cols[iTitle] : cols[0]) || "";
    const rawAudio = iAudio >= 0 ? cols[iAudio] || "" : "";
    const rawLink = iLink >= 0 ? cols[iLink] || "" : "";
    const candidateUrl = /^https?:\/\//i.test(rawAudio) ? rawAudio : (/^https?:\/\//i.test(rawLink) ? rawLink : "");
    if (!title && !candidateUrl) continue;

    const artist = (iArtist >= 0 ? cols[iArtist] : cols[1]) || originSource || "Catalogue Artist";
    const rawGenre = (iGenre >= 0 ? cols[iGenre] : "") || "";
    const rawYear = (iYear >= 0 ? cols[iYear] : "") || "";
    const album = (iAlbum >= 0 ? cols[iAlbum] : "") || "";
    const duration = (iDur >= 0 ? cols[iDur] : "") || "";
    const rawFormat = (iFormat >= 0 ? cols[iFormat] : "") || "";
    const albumArtUrl = iArt >= 0 && /^https?:\/\//i.test(cols[iArt] || "") ? cols[iArt] : "";
    const playable = AUDIO_EXT_RE.test(rawAudio) || AUDIO_EXT_RE.test(candidateUrl);
    const derivedFormat = rawFormat || (playable ? (candidateUrl.match(AUDIO_EXT_RE)?.[1]?.toUpperCase() || "AUDIO") : "CSV");

    items.push({
      title: title || "Untitled Track",
      artist,
      genre: rawGenre || inferGenreFromText(`${title} ${artist} ${album}`),
      releaseYear: inferYearFromText(rawYear) || inferYearFromText(title) || "",
      album,
      audioUrl: playable ? (rawAudio || candidateUrl) : (rawAudio && /^https?:\/\//i.test(rawAudio) ? rawAudio : ""),
      linkUrl: /^https?:\/\//i.test(rawLink) ? rawLink : candidateUrl,
      source: originSource || "CSV",
      format: derivedFormat,
      duration: duration || (playable ? "Stream" : "Link"),
      albumArtUrl: albumArtUrl || undefined,
      playable,
    });
  }
  return items;
}

async function readLimitedText(resp: globalThis.Response, maxBytes = 1024 * 1024): Promise<string> {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function decodeHtmlEntities(str: string): string {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/\s+/g, " ")
    .trim();
}

function getAttrFromTag(tagHtml: string, attrName: string): string {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = tagHtml.match(re);
  return decodeHtmlEntities(m ? (m[1] ?? m[2] ?? m[3] ?? "") : "");
}

function resolveOptionalHttpUrl(raw: string, baseUrl: URL): string {
  const s = decodeHtmlEntities(raw).replace(/\\\//g, "/").trim();
  if (!s || s.startsWith("javascript:") || s.startsWith("data:") || s.startsWith("#")) return "";
  try {
    const u = new URL(s, baseUrl);
    return (u.protocol === "http:" || u.protocol === "https:") ? u.href : "";
  } catch {
    return "";
  }
}

function extractMusicFromRssXml(xml: string, baseUrl: URL): { pageTitle: string; items: ExtractedMusicItem[] } {
  const channelHead = xml.split(/<(?:item|entry)\b/i)[0] || xml.slice(0, 4000);
  const chTitleMatch = channelHead.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = decodeHtmlEntities(chTitleMatch ? chTitleMatch[1] : baseUrl.hostname) || baseUrl.hostname;
  const chAuthorMatch = channelHead.match(/<(?:itunes:author|dc:creator|author)[^>]*>([\s\S]*?)<\/(?:itunes:author|dc:creator|author)>/i);
  const chAuthor = decodeHtmlEntities(chAuthorMatch ? chAuthorMatch[1] : baseUrl.hostname) || baseUrl.hostname;
  const chImgMatch =
    channelHead.match(/<itunes:image\b[^>]*href=["']([^"']+)["']/i) ||
    channelHead.match(/<image\b[\s\S]*?<url[^>]*>([\s\S]*?)<\/url>/i);
  const chArt = chImgMatch ? resolveOptionalHttpUrl(chImgMatch[1], baseUrl) : "";
  const chCatMatch = channelHead.match(/<itunes:category\b[^>]*text=["']([^"']+)["']/i);
  const chGenre = chCatMatch ? decodeHtmlEntities(chCatMatch[1]) : "";

  const items: ExtractedMusicItem[] = [];
  const seen = new Set<string>();
  const entryMatches = xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi);

  for (const em of entryMatches) {
    if (items.length >= 150) break;
    const block = em[0];
    const tMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = decodeHtmlEntities(tMatch ? tMatch[1] : "");
    if (!title) continue;

    let rawAudio = "";
    const encTags = block.matchAll(/<(?:enclosure|media:content)\b[^>]*>/gi);
    for (const et of encTags) {
      const urlAttr = getAttrFromTag(et[0], "url");
      const typeAttr = getAttrFromTag(et[0], "type").toLowerCase();
      if (urlAttr && (typeAttr.startsWith("audio/") || typeAttr.includes("ogg") || looksLikeAudioUrl(urlAttr) || !typeAttr)) {
        rawAudio = urlAttr;
        break;
      }
    }
    if (!rawAudio) {
      const linkEncTags = block.matchAll(/<link\b[^>]*>/gi);
      for (const lt of linkEncTags) {
        const rel = getAttrFromTag(lt[0], "rel").toLowerCase();
        const href = getAttrFromTag(lt[0], "href");
        const typeAttr = getAttrFromTag(lt[0], "type").toLowerCase();
        if (href && (rel === "enclosure" || typeAttr.startsWith("audio/") || looksLikeAudioUrl(href))) {
          rawAudio = href;
          break;
        }
      }
    }

    const linkMatch =
      block.match(/<link[^>]*>([\s\S]*?)<\/link>/i) ||
      block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/i);
    const absAudio = resolveOptionalHttpUrl(rawAudio, baseUrl);
    const absLink = resolveOptionalHttpUrl(linkMatch ? linkMatch[1] : "", baseUrl) || baseUrl.href;
    if (!absAudio && !absLink) continue;

    const dedupeKey = (absAudio || `${absLink}::${title}`).toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const aMatch = block.match(/<(?:itunes:author|dc:creator)[^>]*>([\s\S]*?)<\/(?:itunes:author|dc:creator)>/i);
    const artist = decodeHtmlEntities(aMatch ? aMatch[1] : "") || chAuthor;
    const durMatch = block.match(/<itunes:duration[^>]*>([\s\S]*?)<\/itunes:duration>/i);
    const duration = decodeHtmlEntities(durMatch ? durMatch[1] : "") || (absAudio ? "Stream" : "Link");
    const pubMatch = block.match(/<(?:pubDate|published|updated)[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated)>/i);
    const releaseYear = inferYearFromText(pubMatch ? pubMatch[1] : title);
    const imgMatch =
      block.match(/<itunes:image\b[^>]*href=["']([^"']+)["']/i) ||
      block.match(/<media:thumbnail\b[^>]*url=["']([^"']+)["']/i);
    const itemArt = (imgMatch ? resolveOptionalHttpUrl(imgMatch[1], baseUrl) : "") || chArt;
    const metaInfo = absAudio ? cleanTitleFromUrl(new URL(absAudio)) : null;

    items.push({
      title,
      artist,
      genre: chGenre || inferGenreFromText(`${title} ${artist} ${pageTitle}`),
      releaseYear,
      album: pageTitle !== title ? pageTitle.slice(0, 72) : "",
      audioUrl: absAudio,
      linkUrl: absLink,
      source: baseUrl.hostname,
      format: absAudio ? (metaInfo?.format || "AUDIO") : "RSS",
      duration,
      albumArtUrl: itemArt || undefined,
      playable: Boolean(absAudio),
    });
  }

  return { pageTitle, items };
}

function extractMusicFromM3uOrPls(text: string, baseUrl: URL): { pageTitle: string; items: ExtractedMusicItem[] } {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items: ExtractedMusicItem[] = [];
  const seen = new Set<string>();
  const pageTitle = decodeURIComponent(baseUrl.pathname.split("/").filter(Boolean).pop() || baseUrl.hostname);

  if (/^\[playlist\]/i.test(lines[0] || "") || lines.some((l) => /^File\d+=/i.test(l))) {
    const fileMap = new Map<string, string>();
    const titleMap = new Map<string, string>();
    for (const line of lines) {
      const fm = line.match(/^File(\d+)=(.+)$/i);
      if (fm) fileMap.set(fm[1], fm[2].trim());
      const tm = line.match(/^Title(\d+)=(.+)$/i);
      if (tm) titleMap.set(tm[1], tm[2].trim());
    }
    for (const [num, rawHref] of fileMap.entries()) {
      const absUrl = resolveOptionalHttpUrl(rawHref, baseUrl);
      if (!absUrl || seen.has(absUrl.toLowerCase())) continue;
      seen.add(absUrl.toLowerCase());
      const meta = cleanTitleFromUrl(new URL(absUrl));
      const rawTitle = titleMap.get(num) || meta.title;
      items.push({
        title: rawTitle,
        artist: meta.artist,
        genre: inferGenreFromText(`${rawTitle} ${pageTitle}`),
        releaseYear: inferYearFromText(rawTitle),
        album: pageTitle,
        audioUrl: absUrl,
        linkUrl: baseUrl.href,
        source: baseUrl.hostname,
        format: PLAYLIST_EXT_RE.test(absUrl) ? "STREAM" : meta.format,
        duration: "Stream",
        playable: true,
      });
    }
    return { pageTitle, items };
  }

  let pendingTitle = "";
  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      const commaIdx = line.indexOf(",");
      pendingTitle = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : "";
      continue;
    }
    if (line.startsWith("#")) continue;
    const absUrl = resolveOptionalHttpUrl(line, baseUrl);
    if (!absUrl || seen.has(absUrl.toLowerCase())) {
      pendingTitle = "";
      continue;
    }
    seen.add(absUrl.toLowerCase());
    const meta = cleanTitleFromUrl(new URL(absUrl));
    const title = pendingTitle || meta.title;
    pendingTitle = "";
    items.push({
      title,
      artist: meta.artist,
      genre: inferGenreFromText(`${title} ${pageTitle}`),
      releaseYear: inferYearFromText(title),
      album: pageTitle,
      audioUrl: absUrl,
      linkUrl: baseUrl.href,
      source: baseUrl.hostname,
      format: PLAYLIST_EXT_RE.test(absUrl) ? "HLS" : meta.format,
      duration: "Stream",
      playable: true,
    });
  }
  return { pageTitle, items };
}

function encodeUrlPathSegments(fileName: string): string {
  return String(fileName || "")
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function extractMusicFromArchiveMetadata(payload: Record<string, unknown>, identifier: string, fallbackPageUrl: string): { pageTitle: string; items: ExtractedMusicItem[] } {
  const md = (payload.metadata && typeof payload.metadata === "object" ? payload.metadata : {}) as Record<string, unknown>;
  const files = Array.isArray(payload.files) ? (payload.files as Array<Record<string, unknown>>) : [];
  const albumTitle = String(md.title || identifier || "Internet Archive").trim();
  const creatorVal = Array.isArray(md.creator) ? String(md.creator[0] || "") : String(md.creator || "");
  const artist = creatorVal.trim() || "archive.org";
  const subjectVal = Array.isArray(md.subject) ? md.subject.join(" ") : String(md.subject || "");
  const releaseYear = inferYearFromText(String(md.date || md.year || md.publicdate || ""));
  const genre = inferGenreFromText(`${subjectVal} ${albumTitle} ${artist}`);
  const coverUrl = `https://archive.org/services/img/${encodeURIComponent(identifier)}`;

  const audioCandidates = files.filter((f) => {
    const name = String(f?.name || "");
    const fmt = String(f?.format || "").toLowerCase();
    return Boolean(name) && (AUDIO_EXT_RE.test(name) || /(mp3|ogg|flac|wave|wav|aac|m4a|opus)/.test(fmt));
  });

  // Prefer non-64kb files when higher-bitrate tracks exist
  const filtered = audioCandidates.some((f) => !/_64kb\.mp3$/i.test(String(f.name || "")))
    ? audioCandidates.filter((f) => !/_64kb\.mp3$/i.test(String(f.name || "")))
    : audioCandidates;

  const items: ExtractedMusicItem[] = [];
  const seenBase = new Set<string>();
  for (const f of filtered) {
    if (items.length >= 120) break;
    const name = String(f.name || "").trim();
    const baseKey = name.replace(/\.[^/.]+$/, "").toLowerCase();
    if (seenBase.has(baseKey)) continue;
    seenBase.add(baseKey);
    const dlUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeUrlPathSegments(name)}`;
    const trackTitle = String(f.title || cleanTitleFromUrl(new URL(dlUrl)).title || name).trim();
    const trackArtist = String(f.artist || f.creator || artist).trim();
    const ext = (name.match(AUDIO_EXT_RE)?.[1] || "MP3").toUpperCase();
    items.push({
      title: trackTitle,
      artist: trackArtist,
      genre,
      releaseYear,
      album: albumTitle.slice(0, 72),
      audioUrl: dlUrl,
      linkUrl: fallbackPageUrl || `https://archive.org/details/${encodeURIComponent(identifier)}`,
      source: "archive.org",
      format: ext,
      duration: typeof f.length === "string" && f.length ? f.length : "Stream",
      albumArtUrl: coverUrl,
      playable: true,
    });
  }
  return { pageTitle: albumTitle, items };
}

function extractMusicFromJsonPayload(data: unknown, baseUrl: URL): { pageTitle: string; items: ExtractedMusicItem[] } {
  if (!data || typeof data !== "object") {
    return { pageTitle: baseUrl.hostname, items: [] };
  }
  const obj = data as Record<string, unknown>;

  // Archive.org metadata API payload
  if (Array.isArray(obj.files) && obj.metadata && typeof obj.metadata === "object") {
    const idMatch = baseUrl.pathname.match(/\/(?:metadata|details)\/([^/?#]+)/i);
    const identifier = idMatch ? decodeURIComponent(idMatch[1]) : String((obj.metadata as Record<string, unknown>).identifier || "");
    if (identifier) {
      return extractMusicFromArchiveMetadata(obj, identifier, `https://archive.org/details/${encodeURIComponent(identifier)}`);
    }
  }

  // Generic arrays or iTunes Search API results
  const rawList = Array.isArray(data)
    ? data
    : (Array.isArray(obj.results)
      ? obj.results
      : (Array.isArray(obj.tracks)
        ? obj.tracks
        : (Array.isArray(obj.items) ? obj.items : [])));

  const items: ExtractedMusicItem[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object" || items.length >= 150) continue;
    const rec = raw as Record<string, unknown>;
    const title = String(rec.title || rec.trackName || rec.name || "").trim();
    const rawAudio = String(rec.audioUrl || rec.streamUrl || rec.previewUrl || rec.src || (looksLikeAudioUrl(String(rec.url || "")) ? rec.url : "") || "").trim();
    const rawLink = String(rec.linkUrl || rec.externalUrl || rec.trackViewUrl || rec.url || baseUrl.href).trim();
    const absAudio = resolveOptionalHttpUrl(rawAudio, baseUrl);
    const absLink = resolveOptionalHttpUrl(rawLink, baseUrl) || baseUrl.href;
    if (!title && !absAudio) continue;
    const key = (absAudio || `${absLink}::${title}`).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const artist = String(rec.artist || rec.artistName || baseUrl.hostname).trim();
    const album = String(rec.album || rec.collectionName || "").trim();
    const genre = String(rec.genre || rec.primaryGenreName || "").trim() || inferGenreFromText(`${title} ${artist} ${album}`);
    const releaseYear = inferYearFromText(String(rec.releaseYear || rec.releaseDate || rec.year || ""));
    const art = resolveOptionalHttpUrl(String(rec.albumArtUrl || rec.artworkUrl100 || rec.image || ""), baseUrl);
    const playable = Boolean(absAudio);

    items.push({
      title: title || cleanTitleFromUrl(new URL(absAudio)).title,
      artist,
      genre,
      releaseYear,
      album,
      audioUrl: absAudio,
      linkUrl: absLink,
      source: String(rec.source || baseUrl.hostname),
      format: playable ? (absAudio.match(AUDIO_EXT_RE)?.[1]?.toUpperCase() || "AUDIO") : "LINK",
      duration: String(rec.duration || (playable ? "Stream" : "Link")),
      albumArtUrl: art || undefined,
      playable,
    });
  }

  return { pageTitle: String(obj.title || baseUrl.hostname), items };
}

function extractMusicFromHtml(
  html: string,
  baseUrl: URL
): { pageTitle: string; items: ExtractedMusicItem[]; rssFeedUrl?: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = decodeHtmlEntities(titleMatch ? titleMatch[1] : baseUrl.hostname) || baseUrl.hostname;

  const metaVal = (prop: string): string => {
    const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m =
      html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i")) ||
      html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"));
    return m ? decodeHtmlEntities(m[1]) : "";
  };

  const ogTitle = metaVal("og:title") || pageTitle;
  const ogArtist = metaVal("music:musician") || metaVal("author") || baseUrl.hostname;
  const ogYear = inferYearFromText(metaVal("music:release_date") || metaVal("article:published_time") || html.slice(0, 8000));
  const rawOgArt = metaVal("og:image") || metaVal("twitter:image");
  const ogArt = rawOgArt ? resolveOptionalHttpUrl(rawOgArt, baseUrl) : "";
  const ogAudio =
    metaVal("og:audio:secure_url") ||
    metaVal("og:audio:url") ||
    metaVal("og:audio") ||
    metaVal("twitter:player:stream");

  const items: ExtractedMusicItem[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: ExtractedMusicItem) => {
    const key = item.audioUrl
      ? item.audioUrl.toLowerCase()
      : `${(item.linkUrl || "").toLowerCase()}::${(item.title || "").toLowerCase()}`;
    if (!key || seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  let rssFeedUrl = "";
  const linkTagMatches = html.matchAll(/<link\b[^>]*>/gi);
  for (const lm of linkTagMatches) {
    const rel = getAttrFromTag(lm[0], "rel").toLowerCase();
    const typeAttr = getAttrFromTag(lm[0], "type").toLowerCase();
    const href = getAttrFromTag(lm[0], "href");
    if (!href) continue;
    if (!rssFeedUrl && (typeAttr.includes("rss") || typeAttr.includes("atom"))) {
      rssFeedUrl = resolveOptionalHttpUrl(href, baseUrl);
    } else if (rel === "enclosure" || typeAttr.startsWith("audio/")) {
      const abs = resolveOptionalHttpUrl(href, baseUrl);
      if (abs) {
        const meta = cleanTitleFromUrl(new URL(abs));
        pushUnique({
          title: ogTitle || meta.title,
          artist: ogArtist,
          genre: inferGenreFromText(`${ogTitle} ${ogArtist}`),
          releaseYear: ogYear,
          album: "",
          audioUrl: abs,
          linkUrl: baseUrl.href,
          source: baseUrl.hostname,
          format: meta.format,
          duration: "Stream",
          albumArtUrl: ogArt || undefined,
          playable: true,
        });
      }
    }
  }

  // Recursive JSON-LD scanner (MusicAlbum.track, ItemList, AudioObject, MusicRecording, PodcastEpisode)
  const visitJsonLdNode = (
    node: unknown,
    ctx: { album?: string; artist?: string; year?: string; genre?: string; art?: string }
  ) => {
    if (!node || items.length >= 150) return;
    if (Array.isArray(node)) {
      node.forEach((child) => visitJsonLdNode(child, ctx));
      return;
    }
    if (typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (Array.isArray(rec["@graph"])) {
      visitJsonLdNode(rec["@graph"], ctx);
    }

    const typeStr = String(rec["@type"] || "").toLowerCase();
    const recName = typeof rec.name === "string" ? decodeHtmlEntities(rec.name) : "";
    const byArtist = typeof rec.byArtist === "string"
      ? rec.byArtist
      : (Array.isArray(rec.byArtist) ? (rec.byArtist[0] as Record<string, unknown> | undefined)?.name : (rec.byArtist as Record<string, unknown> | undefined)?.name)
      || (typeof rec.author === "string" ? rec.author : (rec.author as Record<string, unknown> | undefined)?.name)
      || ctx.artist
      || ogArtist;
    const rawImg = typeof rec.image === "string"
      ? rec.image
      : (Array.isArray(rec.image) ? String(rec.image[0] || "") : String((rec.image as Record<string, unknown> | undefined)?.url || ""));
    const absArt = (rawImg ? resolveOptionalHttpUrl(rawImg, baseUrl) : "") || ctx.art || ogArt;
    const genreVal = Array.isArray(rec.genre) ? String(rec.genre[0] || "") : String(rec.genre || ctx.genre || "");
    const yearVal = inferYearFromText(String(rec.datePublished || rec.copyrightYear || ctx.year || ogYear));
    const albumName = /(album|playlist|podcastseries)/.test(typeStr) && recName
      ? recName
      : (typeof (rec.inAlbum as Record<string, unknown> | undefined)?.name === "string"
        ? String((rec.inAlbum as Record<string, unknown>).name)
        : (ctx.album || ""));

    const audioObj = rec.audio && typeof rec.audio === "object" ? (rec.audio as Record<string, unknown>) : null;
    const assocMedia = rec.associatedMedia && typeof rec.associatedMedia === "object" ? (rec.associatedMedia as Record<string, unknown>) : null;
    const rawContentUrl = String(
      rec.contentUrl ||
      audioObj?.contentUrl ||
      assocMedia?.contentUrl ||
      (looksLikeAudioUrl(String(rec.url || "")) ? rec.url : "") ||
      ""
    ).trim();
    const absAudio = resolveOptionalHttpUrl(rawContentUrl, baseUrl);
    const absLink = resolveOptionalHttpUrl(String(rec.url || ""), baseUrl) || baseUrl.href;
    const isMediaType = /(musicrecording|audioobject|podcastepisode|song|track)/.test(typeStr);

    if (absAudio || (isMediaType && recName)) {
      const playable = Boolean(absAudio);
      pushUnique({
        title: recName || (absAudio ? cleanTitleFromUrl(new URL(absAudio)).title : ogTitle),
        artist: String(byArtist || baseUrl.hostname),
        genre: genreVal || inferGenreFromText(`${recName} ${albumName} ${ogTitle}`),
        releaseYear: yearVal || ogYear,
        album: albumName,
        audioUrl: absAudio,
        linkUrl: absLink,
        source: baseUrl.hostname,
        format: playable ? (absAudio.match(AUDIO_EXT_RE)?.[1]?.toUpperCase() || "AUDIO") : "LINK",
        duration: "Stream",
        albumArtUrl: absArt || undefined,
        playable,
      });
    }

    const nextCtx = {
      album: albumName,
      artist: String(byArtist || ctx.artist || ogArtist),
      year: yearVal || ctx.year || ogYear,
      genre: genreVal || ctx.genre,
      art: absArt,
    };
    if (rec.track) visitJsonLdNode(rec.track, nextCtx);
    if (rec.itemListElement) visitJsonLdNode(rec.itemListElement, nextCtx);
    if (rec.hasPart) visitJsonLdNode(rec.hasPart, nextCtx);
    if (rec.item) visitJsonLdNode(rec.item, nextCtx);
    if (rec.mainEntity) visitJsonLdNode(rec.mainEntity, nextCtx);
    if (rec.associatedMedia) visitJsonLdNode(rec.associatedMedia, nextCtx);
    if (rec.audio) visitJsonLdNode(rec.audio, nextCtx);
  };

  const ldMatches = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of ldMatches) {
    try {
      const parsed = JSON.parse(m[1].trim());
      visitJsonLdNode(parsed, {});
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  if (ogAudio) {
    const abs = resolveOptionalHttpUrl(ogAudio, baseUrl);
    if (abs) {
      pushUnique({
        title: ogTitle,
        artist: ogArtist,
        genre: inferGenreFromText(`${ogTitle} ${ogArtist}`),
        releaseYear: ogYear,
        album: "",
        audioUrl: abs,
        linkUrl: baseUrl.href,
        source: baseUrl.hostname,
        format: abs.match(AUDIO_EXT_RE)?.[1]?.toUpperCase() || "AUDIO",
        duration: "Stream",
        albumArtUrl: ogArt || undefined,
        playable: true,
      });
    }
  }

  // Extract Bandcamp-style embedded trackinfo JSON if present
  const tralbumArtistMatch = html.match(/["']artist["']\s*:\s*["']([^"']+)["']/i);
  const tralbumTitleMatch = html.match(/["']album_title["']\s*:\s*["']([^"']+)["']/i);
  const trackInfoMatch = html.match(/trackinfo["']?\s*:\s*(\[[\s\S]*?\])\s*,\s*["']?(?:playing_from|album_is_preorder|current|url|is_band_member)/i);
  if (trackInfoMatch) {
    try {
      const tracksArr = JSON.parse(trackInfoMatch[1]);
      if (Array.isArray(tracksArr)) {
        for (const tr of tracksArr) {
          if (!tr || typeof tr !== "object" || items.length >= 150) continue;
          const fileObj = tr.file && typeof tr.file === "object" ? (tr.file as Record<string, unknown>) : null;
          const streamVal = fileObj ? String(fileObj["mp3-128"] || Object.values(fileObj)[0] || "") : "";
          const absAudio = resolveOptionalHttpUrl(streamVal, baseUrl);
          if (!absAudio) continue;
          const tTitle = decodeHtmlEntities(String(tr.title || "Track"));
          const tArtist = decodeHtmlEntities(String(tr.artist || tralbumArtistMatch?.[1] || ogArtist));
          const tAlbum = decodeHtmlEntities(String(tralbumTitleMatch?.[1] || pageTitle));
          pushUnique({
            title: tTitle,
            artist: tArtist,
            genre: inferGenreFromText(`${tTitle} ${tAlbum} ${ogTitle}`),
            releaseYear: ogYear,
            album: tAlbum.slice(0, 64),
            audioUrl: absAudio,
            linkUrl: resolveOptionalHttpUrl(String(tr.title_link || ""), baseUrl) || baseUrl.href,
            source: baseUrl.hostname,
            format: "MP3",
            duration: "Stream",
            albumArtUrl: ogArt || undefined,
            playable: true,
          });
        }
      }
    } catch {}
  }

  // Scan <audio>, <source>, and <a> tags including nested inner HTML labels and data-* audio attributes
  const mediaTagRe = /<(audio|source|a|div|li|button|span)\b([^>]*)>(?:([\s\S]{0,400}?)<\/\1>)?/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = mediaTagRe.exec(html)) !== null && items.length < 150) {
    const tagName = tagMatch[1].toLowerCase();
    const attrs = tagMatch[2] || "";
    const innerHtml = tagMatch[3] || "";
    const candidateAttrs = [
      getAttrFromTag(attrs, "src"),
      getAttrFromTag(attrs, "href"),
      getAttrFromTag(attrs, "data-src"),
      getAttrFromTag(attrs, "data-audio"),
      getAttrFromTag(attrs, "data-mp3"),
      getAttrFromTag(attrs, "data-stream"),
      getAttrFromTag(attrs, "data-stream-url"),
      getAttrFromTag(attrs, "data-track-url"),
      getAttrFromTag(attrs, "data-file"),
    ].filter(Boolean);

    for (const rawCandidate of candidateAttrs) {
      if (tagName !== "audio" && tagName !== "source" && tagName !== "a" && !looksLikeAudioUrl(rawCandidate)) continue;
      if (!looksLikeAudioUrl(rawCandidate) && !CSV_EXT_RE.test(rawCandidate) && !PLAYLIST_EXT_RE.test(rawCandidate)) {
        if (tagName !== "source" && tagName !== "audio") continue;
      }
      const resolvedUrl = resolveOptionalHttpUrl(rawCandidate, baseUrl);
      if (!resolvedUrl) continue;
      const parsed = new URL(resolvedUrl);
      const isCsv = CSV_EXT_RE.test(parsed.pathname);
      const isPlaylist = PLAYLIST_EXT_RE.test(parsed.pathname);
      const meta = cleanTitleFromUrl(parsed);
      const labelAttr = getAttrFromTag(attrs, "data-title") || getAttrFromTag(attrs, "title") || getAttrFromTag(attrs, "aria-label");
      const innerText = decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, " "));
      const rawTitle = (labelAttr && labelAttr.length > 1) ? labelAttr : innerText;
      const cleanTitle = rawTitle && rawTitle.length > 1 && rawTitle.length < 110 && !/^(download|play|listen|audio|mp3|ogg|wav)$/i.test(rawTitle)
        ? rawTitle
        : meta.title;
      const artistAttr = getAttrFromTag(attrs, "data-artist");
      pushUnique({
        title: cleanTitle,
        artist: artistAttr || (meta.artist === parsed.hostname ? ogArtist : meta.artist),
        genre: inferGenreFromText(`${cleanTitle} ${ogTitle} ${parsed.pathname}`),
        releaseYear: inferYearFromText(cleanTitle) || ogYear,
        album: pageTitle !== cleanTitle ? pageTitle.slice(0, 64) : "",
        audioUrl: isCsv ? "" : parsed.href,
        linkUrl: isCsv ? parsed.href : baseUrl.href,
        source: parsed.hostname,
        format: isCsv ? "CSV" : (isPlaylist ? "STREAM" : meta.format),
        duration: isCsv ? "CSV" : "Stream",
        albumArtUrl: ogArt || undefined,
        playable: !isCsv,
      });
    }
  }

  // Fallback scan for direct audio URLs embedded inside inline JS/JSON scripts
  if (items.length < 40) {
    const normalizedHtmlUrls = html.replace(/\\\//g, "/");
    const embeddedAudioRe = /https?:\/\/[^\s"'<>\\`]+\.(?:mp3|wav|ogg|oga|m4a|aac|flac|opus)(?:\?[^\s"'<>\\`]*)?/gi;
    let emMatch: RegExpExecArray | null;
    while ((emMatch = embeddedAudioRe.exec(normalizedHtmlUrls)) !== null && items.length < 120) {
      const abs = resolveOptionalHttpUrl(emMatch[0], baseUrl);
      if (!abs) continue;
      const parsed = new URL(abs);
      const meta = cleanTitleFromUrl(parsed);
      pushUnique({
        title: meta.title,
        artist: meta.artist === parsed.hostname ? ogArtist : meta.artist,
        genre: inferGenreFromText(`${meta.title} ${ogTitle} ${parsed.pathname}`),
        releaseYear: inferYearFromText(meta.title) || ogYear,
        album: pageTitle !== meta.title ? pageTitle.slice(0, 64) : "",
        audioUrl: parsed.href,
        linkUrl: baseUrl.href,
        source: parsed.hostname,
        format: meta.format,
        duration: "Stream",
        albumArtUrl: ogArt || undefined,
        playable: true,
      });
    }
  }

  // If no direct audio file links were found on the page, return the release page entry itself
  if (!items.length && ogTitle) {
    pushUnique({
      title: ogTitle,
      artist: ogArtist,
      genre: inferGenreFromText(`${ogTitle} ${ogArtist}`),
      releaseYear: ogYear,
      album: "",
      audioUrl: "",
      linkUrl: baseUrl.href,
      source: baseUrl.hostname,
      format: "LINK",
      duration: "Link",
      albumArtUrl: ogArt || undefined,
      playable: false,
    });
  }

  return { pageTitle, items, rssFeedUrl: rssFeedUrl || undefined };
}

const EXTRACTOR_REQUEST_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml,application/rss+xml,application/json,text/csv,audio/*,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

async function extractFromTargetUrlServer(rawUrl: string, timeoutMs = 12000): Promise<{
  kind: string;
  pageTitle: string;
  items: ExtractedMusicItem[];
}> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const { resp, finalUrl } = await fetchSafePublic(rawUrl, {
      method: "GET",
      signal: controller.signal,
      headers: EXTRACTOR_REQUEST_HEADERS,
    });
    if (!resp.ok) {
      await resp.body?.cancel();
      throw new Error(`Remote server returned HTTP ${resp.status}.`);
    }

    const contentType = (resp.headers.get("content-type") || "").toLowerCase();

    if (
      contentType.startsWith("audio/") ||
      contentType.includes("application/ogg") ||
      (looksLikeAudioUrl(finalUrl.href) && !contentType.includes("text/html") && !contentType.includes("application/json"))
    ) {
      await resp.body?.cancel();
      const meta = cleanTitleFromUrl(finalUrl);
      const byteSize = Number(resp.headers.get("content-length") || 0) || 0;
      return {
        kind: "audio",
        pageTitle: meta.title,
        items: [
          {
            title: meta.title,
            artist: meta.artist,
            genre: inferGenreFromText(`${meta.title} ${finalUrl.pathname}`),
            releaseYear: inferYearFromText(finalUrl.pathname),
            album: "",
            audioUrl: finalUrl.href,
            linkUrl: "",
            source: finalUrl.hostname,
            format: meta.format,
            duration: "Stream",
            byteSize,
            playable: true,
          } as ExtractedMusicItem & { byteSize: number },
        ],
      };
    }

    // Archive.org details page: prefer official JSON metadata API for clean complete tracklists
    const archiveMatch =
      finalUrl.hostname.toLowerCase().endsWith("archive.org")
        ? finalUrl.pathname.match(/^\/details\/([^/?#]+)/i)
        : null;
    if (archiveMatch) {
      await resp.body?.cancel();
      const identifier = decodeURIComponent(archiveMatch[1]);
      const metaApiUrl = `https://archive.org/metadata/${encodeURIComponent(identifier)}`;
      const { resp: metaResp } = await fetchSafePublic(metaApiUrl, {
        method: "GET",
        signal: controller.signal,
        headers: EXTRACTOR_REQUEST_HEADERS,
      });
      if (metaResp.ok) {
        const jsonText = await readLimitedText(metaResp, 1536 * 1024);
        const parsed = JSON.parse(jsonText) as Record<string, unknown>;
        const extracted = extractMusicFromArchiveMetadata(parsed, identifier, finalUrl.href);
        if (extracted.items.length > 0) {
          return { kind: "archive", pageTitle: extracted.pageTitle, items: extracted.items };
        }
      } else {
        await metaResp.body?.cancel();
      }
    }

    const textBody = await readLimitedText(resp, 1024 * 1024);

    if (
      contentType.includes("mpegurl") ||
      contentType.includes("scpls") ||
      PLAYLIST_EXT_RE.test(finalUrl.pathname) ||
      /^#EXTM3U\b/i.test(textBody.trimStart()) ||
      /^\[playlist\]/i.test(textBody.trimStart())
    ) {
      const m3u = extractMusicFromM3uOrPls(textBody, finalUrl);
      return { kind: "playlist", pageTitle: m3u.pageTitle, items: m3u.items };
    }

    if (contentType.includes("text/csv") || contentType.includes("application/csv") || CSV_EXT_RE.test(finalUrl.pathname)) {
      const items = normalizeCsvToItems(textBody, finalUrl.hostname);
      return {
        kind: "csv",
        pageTitle: finalUrl.pathname.split("/").pop() || "CSV Playlist",
        items,
      };
    }

    if (
      contentType.includes("application/json") ||
      contentType.includes("text/json") ||
      /\.json(\?|$)/i.test(finalUrl.pathname) ||
      /^\s*[\[{]/.test(textBody)
    ) {
      try {
        const parsedJson = JSON.parse(textBody);
        const jsonResult = extractMusicFromJsonPayload(parsedJson, finalUrl);
        if (jsonResult.items.length > 0) {
          return { kind: "json", pageTitle: jsonResult.pageTitle, items: jsonResult.items };
        }
      } catch {}
    }

    if (
      contentType.includes("rss") ||
      contentType.includes("atom") ||
      contentType.includes("xml") ||
      /<rss\b|<feed\b|<channel\b/i.test(textBody.slice(0, 1200))
    ) {
      const rss = extractMusicFromRssXml(textBody, finalUrl);
      if (rss.items.length > 0) {
        return { kind: "rss", pageTitle: rss.pageTitle, items: rss.items };
      }
    }

    if (contentType.includes("text/html") || contentType.includes("application/xhtml") || /<!doctype|<html|<body|<audio|<a\s/i.test(textBody.slice(0, 2000))) {
      const extracted = extractMusicFromHtml(textBody, finalUrl);
      if (extracted.items.every((it) => !it.playable) && extracted.rssFeedUrl) {
        try {
          const { resp: rssResp, finalUrl: rssFinal } = await fetchSafePublic(extracted.rssFeedUrl, {
            method: "GET",
            signal: controller.signal,
            headers: EXTRACTOR_REQUEST_HEADERS,
          });
          if (rssResp.ok) {
            const rssXml = await readLimitedText(rssResp, 1024 * 1024);
            const rss = extractMusicFromRssXml(rssXml, rssFinal);
            if (rss.items.some((x) => x.playable)) {
              return { kind: "rss", pageTitle: rss.pageTitle, items: rss.items };
            }
          } else {
            await rssResp.body?.cancel();
          }
        } catch {}
      }
      return {
        kind: "html",
        pageTitle: extracted.pageTitle,
        items: extracted.items,
      };
    }

    const csvFallback = normalizeCsvToItems(textBody, finalUrl.hostname);
    if (csvFallback.length > 0) {
      return { kind: "csv", pageTitle: finalUrl.hostname, items: csvFallback };
    }

    return { kind: "link", pageTitle: finalUrl.hostname, items: [] };
  } finally {
    clearTimeout(timeout);
  }
}

app.post("/api/music/google-discover", (_req, res) => {
  res.status(503).json({
    error: "AI-powered music discovery is disabled in this standalone build. Use direct URL extraction instead.",
    disabled: true,
    items: [],
    citations: [],
  });
});

app.post("/api/music/extract-url", async (req, res) => {
  const body = (req.body || {}) as { url?: string };
  const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
  if (!rawUrl) {
    res.status(400).json({ error: "A valid URL is required." });
    return;
  }

  try {
    await assertSafePublicUrl(rawUrl);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Invalid URL." });
    return;
  }

  try {
    const result = await extractFromTargetUrlServer(rawUrl, 12000);
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to extract URL.";
    res.status(502).json({ error: message });
  }
});

app.get("/api/music/proxy", async (req, res) => {
  const rawUrl = typeof req.query.url === "string" ? req.query.url.trim() : "";
  if (!rawUrl) {
    res.status(400).send("Missing url parameter.");
    return;
  }

  try {
    await assertSafePublicUrl(rawUrl);
  } catch (err) {
    res.status(400).send(err instanceof Error ? err.message : "Invalid URL.");
    return;
  }

  const controller = new AbortController();
  req.on("close", () => controller.abort());
  try {
    const headers: Record<string, string> = {
      "User-Agent": EXTRACTOR_REQUEST_HEADERS["User-Agent"],
      Accept: "audio/*,application/ogg,application/vnd.apple.mpegurl,*/*;q=0.8",
    };
    if (typeof req.headers.range === "string") {
      headers.Range = req.headers.range;
    }
    const { resp: upstream, finalUrl } = await fetchSafePublic(rawUrl, {
      method: "GET",
      signal: controller.signal,
      headers,
    });
    if (!upstream.ok && upstream.status !== 206) {
      await upstream.body?.cancel();
      res.status(upstream.status).send("Upstream audio error.");
      return;
    }

    const ct = (upstream.headers.get("content-type") || "").toLowerCase();
    const urlLooksAudio = looksLikeAudioUrl(finalUrl.href) || looksLikeAudioUrl(rawUrl);
    const isOctetAudio = ct.includes("application/octet-stream") && urlLooksAudio;
    const isAudio =
      ct.startsWith("audio/") ||
      ct.includes("application/ogg") ||
      ct.includes("mpegurl") ||
      ct.includes("text/csv") ||
      isOctetAudio ||
      (urlLooksAudio && !ct.includes("text/html") && !ct.includes("application/xhtml"));

    if (!isAudio) {
      await upstream.body?.cancel();
      res.status(415).send("Destination is not a supported audio stream.");
      return;
    }

    res.status(upstream.status);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=300");
    const passHeaders = ["content-type", "content-length", "content-range", "accept-ranges"];
    for (const h of passHeaders) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    if (!ct || ct.includes("application/octet-stream")) {
      res.setHeader("Content-Type", inferAudioMimeFromUrl(finalUrl.href));
    }
    if (upstream.body) {
      Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
    } else {
      res.end();
    }
  } catch (err) {
    if (!res.headersSent) {
      res.status(502).send(err instanceof Error ? err.message : "Audio proxy failed.");
    }
  }
});

app.post("/api/gemini/command", (_req, res) => {
  res.json({
    reply: "External AI service is disabled in this standalone build. Use the player controls directly.",
    commands: [],
    disabled: true,
  });
});

app.get("/api/music/trending-news", (_req, res) => {
  res.status(503).json({
    error: "AI music news is disabled in this standalone build.",
    disabled: true,
  });
});

async function startServer() {
  const server = http.createServer(app);

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: "spa",
    });
    app.use((req, res, next) => {
      if (req.url && req.url.split("?")[0] === "/@vite/client") {
        const origEnd = res.end.bind(res);
        res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
          if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
            const raw = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
            const patched = raw.replace(
              "transport.connect(createHMRHandler(handleMessage));",
              "/* HMR WebSocket disabled in preview */"
            );
            res.setHeader("Content-Length", Buffer.byteLength(patched, "utf8"));
            return origEnd(patched, "utf8", typeof cb === "function" ? (cb as () => void) : undefined);
          }
          return origEnd(chunk as string, encoding as BufferEncoding, cb as () => void);
        }) as typeof res.end;
      }
      next();
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distDir, "index.html"));
      });
    }
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
