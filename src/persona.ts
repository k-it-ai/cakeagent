// Persona: the assistant's name and face in Telegram.
//
// On first start the agent introduces itself, proposes a name and draws an
// avatar as SVG. Code checks the SVG (no scripts, no external references),
// renders it to PNG with rsvg-convert, and sets it as the bot's profile
// photo. No image API key needed.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSettings, saveSettings, logAudit } from './store.js';
import type { RunState } from './types.js';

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
}

export function personaTools(state: RunState, dataDir: string, deps: PersonaDeps): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  return [
    tool(
      'set_persona',
      'Set your own name and/or avatar in Telegram. For the avatar, draw a friendly, simple square SVG (viewBox 0 0 512 512, flat shapes, ' +
      'a recognisable face or mascot, solid background, no text). It is rendered to PNG and shown to the owner before it becomes the profile photo.',
      {
        name: z.string().min(1).max(64).regex(/^[^\r\n<>]+$/).optional().describe('Your display name'),
        avatarSvg: z.string().max(100_000).optional().describe('Complete SVG document'),
      },
      async (a) => {
        if (state.currentGroupFolder !== 'main') return text('Only available in the main chat.');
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
        if (a.avatarSvg) {
          const problem = checkSvg(a.avatarSvg);
          if (problem) return text(`Avatar rejected: ${problem} ${done.join('; ')}`);
          const dir = join(dataDir, 'tmp');
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const svgPath = join(dir, `avatar-${Date.now()}.svg`);
          const pngPath = svgPath.replace(/\.svg$/, '.png');
          writeFileSync(svgPath, a.avatarSvg, { mode: 0o600 });
          try {
            await rsvg(svgPath, pngPath);
          } catch (err) {
            return text(`Could not render the SVG (${(err as Error).message}). Is librsvg2-bin installed? ${done.join('; ')}`);
          }
          await deps.sendPhoto(pngPath).catch(() => {});
          try {
            await deps.setPhoto(pngPath);
            done.push('avatar set as profile photo');
            logAudit('persona_avatar', pngPath);
          } catch (err) {
            done.push(`avatar shown in chat, but Telegram did not accept it as profile photo (${(err as Error).message.slice(0, 120)}) — the owner can set it in @BotFather with /setuserpic`);
          }
        }
        return text(done.length ? `Done: ${done.join('; ')}.` : 'Nothing to change.');
      },
    ),
  ];
}
