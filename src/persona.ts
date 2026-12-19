// Persona: the assistant's name and face in Telegram.
//
// On first start the agent introduces itself, proposes a name and draws
// up to three avatar drafts as SVG. Code checks each SVG (no scripts, no
// external references) and renders it to PNG with rsvg-convert; the owner
// picks one with a button and it becomes the bot's profile photo. The bot
// description (empty chat + profile line) is set too. No image API key.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { loadSettings, saveSettings, logAudit } from './store.js';
import type { Button } from './types.js';

export function checkSvg(svg: string): string | null {
  if (Buffer.byteLength(svg, 'utf-8') > 100 * 1024) return 'SVG is larger than 100 KB.';
  if (!/^\s*(<\?xml[^>]*\?>\s*)?<svg[\s>]/i.test(svg)) return 'Must be a single <svg> document.';
  if (/<script|<foreignObject|<!ENTITY|<!DOCTYPE|\bon[a-z]+\s*=|javascript:/i.test(svg)) return 'Scripts, entities, event handlers and foreignObject are not allowed.';
  // Only in-document references (#id) and data: images; nothing fetched.
  for (const m of svg.matchAll(/(?:xlink:)?href\s*=\s*["']([^"']*)["']/gi)) {
    if (!m[1]!.startsWith('#') && !m[1]!.startsWith('data:image/')) return 'External references are not allowed.';
  }
  if (/url\(\s*['"]?(?!#)/i.test(svg)) return 'Only url(#id) references are allowed.';
  if (/@import/i.test(svg)) return '@import is not allowed.';
  return null;
}

function rsvg(svgPath: string, pngPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('rsvg-convert', ['--width', '640', '--height', '640', '--keep-aspect-ratio', '--output', pngPath, svgPath],
      { timeout: 30_000 }, (err, _o, stderr) => err ? reject(new Error((stderr || err.message).slice(0, 300))) : resolve());
  });
}

export interface PersonaDeps {
  setName(name: string): Promise<void>;
  setPhoto(pngPath: string): Promise<void>;
  sendPhoto(pngPath: string, caption?: string): Promise<void>;
  sendButtons(text: string, buttons: Button[][]): Promise<number>;
  setDescription(description: string | undefined, short: string | undefined): Promise<void>;
  /** After the run read outside content, the owner confirms a change (ownerOkIfTainted). */
  confirm(title: string, detail: string): Promise<boolean>;
}

// Drafts waiting for the owner's pick (av:<id>:<n>). Kept for an hour.
// Rendered in data/persona: private to the orchestrator, so nothing can swap
// a file under rsvg-convert's output path.
const drafts = new Map<string, { pngs: string[]; expires: number; setPhoto: (png: string) => Promise<void> }>();

/** Button press on an avatar draft. Returns the answer for the owner. */
export async function pickAvatar(data: string): Promise<string> {
  const m = /^av:([0-9a-f]{8}):([0-9])$/.exec(data);
  const d = m ? drafts.get(m[1]!) : undefined;
  if (!d || d.expires < Date.now()) return 'These drafts expired — ask me for new ones.';
  const png = d.pngs[Number(m![2])];
  if (!png) return 'Unknown draft.';
  try {
    await d.setPhoto(png);
    drafts.delete(m![1]!);
    for (const p of d.pngs) rmSync(p, { force: true });
    logAudit('persona_avatar', png);
    return `Draft ${Number(m![2]) + 1} is my profile photo now.`;
  } catch (err) {
    return `Telegram did not take it (${(err as Error).message.slice(0, 120)}). You can set it in @BotFather with /setuserpic.`;
  }
}

const SHORT_RE = /^[^\r\n<>]{1,120}$/;
const DESC_RE = /^[^<>]{1,512}$/;

export function personaTools(dataDir: string, deps: PersonaDeps): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  return [
    tool(
      'set_persona',
      'Set your own name, avatar and bot description in Telegram. For the avatar, draw up to 3 different drafts as simple square SVGs ' +
      '(viewBox 0 0 512 512, flat shapes, a friendly recognisable face or mascot, solid background, no text). They are rendered and shown ' +
      'to the owner with buttons; the owner picks one (one draft: still asks). description (≤512 chars) is shown on the bot\'s empty chat, ' +
      'shortDescription (≤120) on its profile: say plainly what you do for the owner.',
      {
        name: z.string().min(1).max(64).regex(/^[^\r\n<>]+$/).optional().describe('Your display name'),
        avatarSvgs: z.array(z.string().max(100_000)).min(1).max(3).optional().describe('1–3 complete SVG documents'),
        description: z.string().regex(DESC_RE).optional(),
        shortDescription: z.string().regex(SHORT_RE).optional(),
      },
      async (a) => {
        // Name and descriptions are public and outlive the run.
        const change = [a.name && `name: ${a.name}`, a.description && `description: ${a.description}`,
          a.shortDescription && `short description: ${a.shortDescription}`].filter(Boolean).join('\n');
        if (change && !await deps.confirm('Change my Telegram profile', change)) {
          return text('The owner did not approve the profile change.');
        }
        const done: string[] = [];
        if (a.name) {
          try {
            const s = loadSettings();
            s.assistantName = a.name;
            saveSettings(s);
            await deps.setName(a.name);
            done.push(`name set to ${a.name}`);
            logAudit('persona_name', a.name);
          } catch (err) { done.push(`name not changed: ${(err as Error).message.slice(0, 150)}`); }
        }
        if (a.description || a.shortDescription) {
          try {
            await deps.setDescription(a.description, a.shortDescription);
            done.push('description set');
            logAudit('persona_description', (a.shortDescription ?? '').slice(0, 120));
          } catch (err) { done.push(`description not changed: ${(err as Error).message.slice(0, 150)}`); }
        }
        if (a.avatarSvgs?.length) {
          for (const [i, svg] of a.avatarSvgs.entries()) {
            const problem = checkSvg(svg);
            if (problem) return text(`Draft ${i + 1} rejected: ${problem} ${done.join('; ')}`);
          }
          const dir = join(dataDir, 'persona');
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          for (const [k, v] of drafts) if (v.expires < Date.now()) { drafts.delete(k); for (const p of v.pngs) rmSync(p, { force: true }); }
          const id = randomBytes(4).toString('hex');
          const pngs: string[] = [];
          for (const [i, svg] of a.avatarSvgs.entries()) {
            const svgPath = join(dir, `avatar-${id}-${i}.svg`);
            const pngPath = svgPath.replace(/\.svg$/, '.png');
            writeFileSync(svgPath, svg, { mode: 0o600 });
            try {
              await rsvg(svgPath, pngPath);
            } catch (err) {
              return text(`Could not render draft ${i + 1} (${(err as Error).message}). Is librsvg2-bin installed? ${done.join('; ')}`);
            } finally {
              rmSync(svgPath, { force: true });
            }
            pngs.push(pngPath);
            await deps.sendPhoto(pngPath, `Draft ${i + 1}`).catch(() => {});
          }
          drafts.set(id, { pngs, expires: Date.now() + 3600_000, setPhoto: deps.setPhoto });
          await deps.sendButtons('Which one should be my face?', [pngs.map((_, i) => ({ text: `Use ${i + 1}`, data: `av:${id}:${i}` }))]);
          done.push(`${pngs.length} avatar draft(s) shown; the owner picks one with the buttons (do not ask again)`);
        }
        return text(done.length ? `Done: ${done.join('; ')}.` : 'Nothing to change.');
      },
    ),
  ];
}
