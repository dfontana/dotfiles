import type {
  ExtensionDiffFile,
  ExtensionFileViewInput,
  ExtensionFileViewRow,
  ExtensionFileViewSourceRange,
  ExtensionStatusLineControls,
  HunkExtensionAPI,
} from "hunkdiff/extension";

const VIEW_ID = "collapsed";
const STATUS_ITEM_ID = "progress";

function exactSourceLineCount(source: string): number {
  if (source.length === 0) return 0;
  const withoutTerminator = source.endsWith("\n") ? source.slice(0, -1) : source;
  return withoutTerminator.split("\n").length;
}

async function pickCursorAnchor(
  input: ExtensionFileViewInput,
): Promise<ExtensionFileViewSourceRange | null> {
  const firstHunk = input.file.hunks?.[0];
  if (!firstHunk) return null;

  const candidates: Array<{ side: "new" | "old"; range?: readonly [number, number] }> = [
    { side: "new", range: firstHunk.newRange },
    { side: "old", range: firstHunk.oldRange },
  ];

  for (const { side, range } of candidates) {
    if (!range || range[0] < 1) continue;
    const doc = await input.readDocument(side);
    if (input.signal.aborted) return null;
    if (typeof doc !== "string") continue;
    const lineCount = exactSourceLineCount(doc);
    if (lineCount >= 1) {
      const line = Math.min(range[0], lineCount);
      return { side, range: [line, line] };
    }
  }

  return null;
}

function formatFileSummary(file: ExtensionDiffFile): string {
  const hunkCount = file.hunks?.length ?? 0;
  const parts: string[] = [];

  if (file.isBinary) {
    parts.push("binary");
  } else if (file.isTooLarge) {
    parts.push("too large");
  } else {
    parts.push(`+${file.stats.additions} -${file.stats.deletions}`);
    if (hunkCount > 0) {
      parts.push(`${hunkCount} ${hunkCount === 1 ? "hunk" : "hunks"}`);
    }
  }

  return `✓ Reviewed (${parts.join(" · ")})`;
}

export default function (hunk: HunkExtensionAPI) {
  let jumpToNextUnreviewed =
    typeof hunk.config.jump_to_next_unreviewed === "boolean"
      ? hunk.config.jump_to_next_unreviewed
      : true;

  const reviewedPaths = new Set<string>();
  let currentPaths: string[] = [];

  function updateStatusLine(statusLine: ExtensionStatusLineControls | undefined) {
    if (!statusLine) return;

    const total = currentPaths.length;
    let reviewedCount = 0;
    for (const path of currentPaths) {
      if (reviewedPaths.has(path)) reviewedCount++;
    }

    if (reviewedCount === 0 || total === 0) {
      statusLine.clear(STATUS_ITEM_ID);
      return;
    }

    statusLine.set({
      id: STATUS_ITEM_ID,
      alignment: "right",
      spans: [
        {
          text: `✓ ${reviewedCount}/${total} reviewed`,
          tone: reviewedCount === total ? "added" : "muted",
        },
      ],
    });
  }

  function findNextUnreviewed(
    files: readonly ExtensionDiffFile[],
    currentFileId: string | null,
  ): ExtensionDiffFile | null {
    if (files.length === 0) return null;

    const currentIndex =
      currentFileId === null ? -1 : files.findIndex((file) => file.id === currentFileId);

    for (let offset = 1; offset <= files.length; offset++) {
      const candidate = files[(currentIndex + offset) % files.length];
      if (!candidate) continue;
      if (candidate.id !== currentFileId && !reviewedPaths.has(candidate.path)) {
        return candidate;
      }
    }

    return null;
  }

  hunk.registerFileView({
    id: VIEW_ID,
    title: "Collapsed (Reviewed)",
    matches: () => true,
    async layout(input) {
      const hunks = input.file.hunks ?? [];
      const anchor = await pickCursorAnchor(input);
      if (input.signal.aborted) return null;

      const bannerRow: ExtensionFileViewRow = {
        id: "reviewed-banner",
        spans: [{ text: formatFileSummary(input.file), tone: "muted" }],
        ...(anchor ? { sourceRanges: [anchor] } : {}),
      };

      // Hunk requires any row with `sourceRanges` to belong to exactly one hunk extent.
      // For multi-hunk files, route hunks 1..N to an unbound spacer row so row 0 keeps a
      // valid line cursor stop for ↑/↓ navigation.
      if (anchor && hunks.length > 1) {
        return {
          rows: [bannerRow, { id: "reviewed-spacer", spans: [{ text: " " }] }],
          hunkRows: hunks.map((_, index) =>
            index === 0 ? { startRow: 0, endRow: 0 } : { startRow: 1, endRow: 1 },
          ),
        };
      }

      return {
        rows: [bannerRow],
        hunkRows: hunks.map(() => ({ startRow: 0, endRow: 0 })),
      };
    },
  });

  hunk.on("changeset_loaded", ({ changeset }, ctx) => {
    currentPaths = changeset.files.map((file) => file.path);
    const present = new Set(currentPaths);
    for (const path of reviewedPaths) {
      if (!present.has(path)) reviewedPaths.delete(path);
    }
    updateStatusLine(ctx.statusLine);
  });

  hunk.registerCommand(
    {
      id: "toggle",
      title: "Toggle file reviewed (collapse)",
      key: "x",
    },
    (ctx) => {
      const { file, files } = ctx.selection;
      if (!file) {
        ctx.notify("No file selected", "warning");
        return;
      }

      const isCurrentlyCollapsed = ctx.fileViews.isActive(VIEW_ID);
      if (isCurrentlyCollapsed) {
        ctx.fileViews.select(null);
        reviewedPaths.delete(file.path);
        updateStatusLine(ctx.statusLine);
        return;
      }

      ctx.fileViews.select(VIEW_ID);
      reviewedPaths.add(file.path);
      updateStatusLine(ctx.statusLine);

      if (jumpToNextUnreviewed) {
        const next = findNextUnreviewed(files, file.id);
        if (next) {
          ctx.navigation.selectFile(next.id);
        } else {
          ctx.notify("All visible files reviewed");
        }
      }
    },
  );

  hunk.registerCommand(
    {
      id: "next-unreviewed",
      title: "Jump to next unreviewed file",
      key: "X",
    },
    (ctx) => {
      const { file, files } = ctx.selection;
      const next = findNextUnreviewed(files, file?.id ?? null);
      if (next) {
        ctx.navigation.selectFile(next.id);
      } else {
        ctx.notify("All visible files reviewed");
      }
    },
  );

  hunk.registerCommand(
    {
      id: "toggle-auto-jump",
      title: "Toggle auto-jump to next unreviewed file",
    },
    (ctx) => {
      jumpToNextUnreviewed = !jumpToNextUnreviewed;
      ctx.notify(
        `Auto-jump to next unreviewed file: ${jumpToNextUnreviewed ? "on" : "off"}`,
      );
    },
  );
}
