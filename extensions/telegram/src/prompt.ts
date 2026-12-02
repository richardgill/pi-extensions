// Turn incoming Telegram messages into Pi prompt content: their text, plus
// downloaded attachments referenced by local path (images also inlined).

import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { TelegramApi } from "./api";

type TelegramFile = { file_id: string; file_name?: string; mime_type?: string };

export type TelegramMessage = {
  message_id: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot: boolean };
  text?: string;
  caption?: string;
  media_group_id?: string;
  photo?: TelegramFile[];
  document?: TelegramFile;
  video?: TelegramFile;
  audio?: TelegramFile;
  voice?: TelegramFile;
  animation?: TelegramFile;
};

const imageMimeByExtension: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const documentImageMime = (mime: string | undefined, name: string): string | undefined => {
  if (mime === "image/gif") return undefined;
  if (mime?.startsWith("image/")) return mime;
  return imageMimeByExtension[extname(name).toLowerCase()];
};

const mediaFile = (message: TelegramMessage) => {
  const id = message.message_id;
  const photo = message.photo?.at(-1);
  if (photo) return { id: photo.file_id, name: `photo-${id}.jpg`, imageMime: "image/jpeg" };

  // Telegram also sets document for animations. Prefer animation to avoid downloading it twice.
  const media = [
    [
      message.animation,
      "animation",
      message.animation?.mime_type === "image/gif" ? ".gif" : ".mp4",
    ],
    [message.video, "video", ".mp4"],
    [message.audio, "audio", ".mp3"],
    [message.voice, "voice", ".ogg"],
    [message.document, "document", ""],
  ] as const;
  const found = media.find(([file]) => file !== undefined);
  if (!found?.[0]) return undefined;
  const [file, kind, extension] = found;
  const name = file.file_name ?? `${kind}-${id}${extension}`;
  const imageMime = kind === "document" ? documentImageMime(file.mime_type, name) : undefined;
  return { id: file.file_id, name, imageMime };
};

export const buildPrompt = async (
  api: Pick<TelegramApi, "download">,
  messages: TelegramMessage[],
  signal: AbortSignal,
): Promise<(TextContent | ImageContent)[]> => {
  const captions = messages
    .map((message) => (message.text ?? message.caption ?? "").trim())
    .filter(Boolean);
  const paths: string[] = [];
  const images: ImageContent[] = [];
  for (const message of messages) {
    const file = mediaFile(message);
    if (file) {
      const path = await api.download(file.id, file.name, signal);
      paths.push(path);
      if (file.imageMime) {
        images.push({
          type: "image",
          mimeType: file.imageMime,
          data: await readFile(path, { encoding: "base64", signal }),
        });
      }
    }
  }
  if (paths.length)
    captions.push("Attachments saved locally:\n" + paths.map((path) => `- ${path}`).join("\n"));
  return captions.length ? [{ type: "text", text: captions.join("\n\n") }, ...images] : [];
};
