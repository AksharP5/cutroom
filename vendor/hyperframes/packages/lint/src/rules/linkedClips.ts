// Modified by Cutroom so linked clips playing the same file are compared on where that file plays,
// not on their own edges, which crossfade handles and split edits move.
import type { LintContext, HyperframeLintFinding, OpenTag } from "../context";
import { readAttr, truncateSnippet } from "../utils";

const SYNC_TOLERANCE_S = 1e-3;

function readTimingField(tag: OpenTag, attrs: string[], fallback: number): number {
  for (const attr of attrs) {
    const raw = readAttr(tag.raw, attr);
    if (raw === null || raw.trim() === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return fallback;
}

// Members that play the same file stay in sync when they play it at the same rate and put its
// time zero at the same timeline instant. Their own start, duration and media start may differ
// (transition handles, split edits); members playing different files are not compared.
function driftingFields(members: readonly OpenTag[]): string[] {
  const bySrc = new Map<string, OpenTag[]>();
  for (const tag of members) {
    const src = readAttr(tag.raw, "src");
    if (src) bySrc.set(src, [...(bySrc.get(src) ?? []), tag]);
  }
  const drift = new Set<string>();
  for (const group of bySrc.values()) {
    const timings = group.map((tag) => {
      const rate = readTimingField(tag, ["data-playback-rate"], 1);
      const start = readTimingField(tag, ["data-start"], 0);
      const mediaStart = readTimingField(tag, ["data-playback-start", "data-media-start"], 0);
      return { rate, sourceZero: start - mediaStart / rate };
    });
    const [first, ...rest] = timings;
    if (!first) continue;
    if (rest.some(({ rate }) => Math.abs(rate - first.rate) > SYNC_TOLERANCE_S))
      drift.add("playback-rate");
    if (rest.some(({ sourceZero }) => Math.abs(sourceZero - first.sourceZero) > SYNC_TOLERANCE_S))
      drift.add("source offset");
  }
  return [...drift];
}

function compositionScopeOf(tag: OpenTag, compositions: readonly OpenTag[]): number {
  let scope = -1;
  for (const composition of compositions) {
    const end = composition.endIndex ?? composition.closeIndex ?? Number.POSITIVE_INFINITY;
    const encloses = composition.index < tag.index && tag.index < end;
    if (composition !== tag && encloses && composition.index > scope) scope = composition.index;
  }
  return scope;
}

function groupByLink(tags: readonly OpenTag[]): Map<string, { link: string; members: OpenTag[] }> {
  const compositions = tags.filter((tag) =>
    ["data-composition-id", "data-composition-file"].some(
      (name) => readAttr(tag.raw, name) !== null,
    ),
  );
  const groups = new Map<string, { link: string; members: OpenTag[] }>();
  for (const tag of tags) {
    const link = readAttr(tag.raw, "data-link");
    if (!link) continue;
    const key = `${compositionScopeOf(tag, compositions)}\u0000${link}`;
    const group = groups.get(key) ?? { link, members: [] };
    group.members.push(tag);
    groups.set(key, group);
  }
  return groups;
}

const memberLabel = (tag: OpenTag) => {
  const id = readAttr(tag.raw, "id");
  return id ? `#${id}` : `<${tag.name}>`;
};

export function findLinkedClipFindings(ctx: LintContext): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  for (const { link, members } of groupByLink(ctx.tags).values()) {
    const first = members[0];
    if (!first) continue;
    const elementId = readAttr(first.raw, "id") || undefined;
    if (members.length === 1) {
      findings.push({
        code: "linked_clip_orphan",
        severity: "warning",
        message: `${memberLabel(first)} is the only clip with data-link="${link}"; its linked partner is gone.`,
        elementId,
        fixHint: `Remove data-link="${link}" from ${memberLabel(first)}, or restore the partner clip.`,
        snippet: truncateSnippet(first.raw),
      });
      continue;
    }
    const drift = driftingFields(members);
    if (drift.length === 0) continue;
    findings.push({
      code: "linked_clips_out_of_sync",
      severity: "warning",
      message: `Linked clips ${members.map(memberLabel).join(", ")} (data-link="${link}") differ in ${drift.join(", ")}.`,
      elementId,
      fixHint:
        "Linked clips that play the same file must play it in step: give them the same data-playback-rate and the same data-start minus data-media-start divided by that rate, or remove data-link from all of them to unlink.",
      snippet: truncateSnippet(first.raw),
    });
  }
  return findings;
}
