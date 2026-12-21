/**
 * The platform's skills (video-platform skills/<name>/SKILL.md), read where they are, never copied: the engines get
 * the same instructions the studio's Claude reads. Found from the vp command the harness runs (its cli/vp.mjs, or the
 * `vp` on PATH), or HARNESS_VP_ROOT.
 */
import {existsSync, readdirSync, readFileSync, realpathSync} from 'node:fs';
import {delimiter, dirname, join, resolve} from 'node:path';

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** video-platform's folder: the one with cli/vp.mjs and skills/. */
export const vpRoot = (vp: string[], cwd: string, env = process.env): string | undefined => {
  if (env.HARNESS_VP_ROOT) return resolve(env.HARNESS_VP_ROOT);
  const ok = (root: string) => existsSync(join(root, 'cli', 'vp.mjs')) && existsSync(join(root, 'skills'));
  for (const a of vp) {
    if (!/(^|[\\/])vp(\.mjs)?$/.test(a)) continue;
    const candidates = a.includes('/') || a.includes('\\') ? [resolve(cwd, a)] : (env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => join(d, a));
    for (const c of candidates) {
      if (!existsSync(c)) continue;
      const root = dirname(dirname(real(c))); // <root>/cli/vp.mjs, also through node_modules/.bin/vp
      if (ok(root)) return root;
    }
  }
  return undefined;
};

export const listSkills = (root: string) => readdirSync(join(root, 'skills'), {withFileTypes: true}).filter((d) => d.isDirectory() && existsSync(join(root, 'skills', d.name, 'SKILL.md'))).map((d) => d.name).sort();

/**
 * A skill's text. With a step, only what that step needs: the part before "## Steps" (channel context, files) and the
 * step's own numbered item; without, the whole skill.
 */
export const skillText = (root: string, name: string, step?: string): string => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || !existsSync(join(root, 'skills', name, 'SKILL.md'))) throw new Error(`no skill "${name}"; there are: ${listSkills(root).join(', ')}`);
  const text = readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '');
  if (!step) return text;
  const i = text.search(/^## Steps/m);
  if (i < 0) return text;
  const head = text.slice(0, i), rest = text.slice(i);
  const items = rest.split(/\n(?=\d+\. \*\*)/);
  const item = items.find((x) => new RegExp(`^\\d+\\. \\*\\*${step.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(x.trim()));
  if (!item) throw new Error(`skill ${name} has no step "${step}"; steps: ${items.map((x) => /^\d+\. \*\*([^*]+)\*\*/.exec(x.trim())?.[1]).filter(Boolean).join(', ')}`);
  const rules = rest.split('\n')[0];
  return `${head.trim()}\n\n${rules}\n${item.trim()}\n`;
};

