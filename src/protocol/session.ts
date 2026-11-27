import { historySearchSchema } from './history-search';
import { shortcutOverridesSchema } from './shortcuts';
import { fileHistorySchema } from './history';
import { fileSortSchema } from './file-sort';
import { translate } from '../i18n/index';
import { z } from 'zod';
const text = z.string().min(1).max(4096);
const graphColor = z.string().regex(/^#[0-9a-f]{6}$/i);
const graphColors = z
  .object({
    light: z.array(graphColor).min(4).max(16).readonly(),
    dark: z.array(graphColor).min(4).max(16).readonly(),
  })
  .refine(
    (colors) => colors.light.length === colors.dark.length,
    translate('en', 'session.lightAndDarkGraphPalettesMustHaveTheSame'),
  );
export const sessionSchema = z
  .object({
    version: z.literal(2).optional(),
    changeListMode: z.enum(['split', 'unified']).optional(),
    fileSort: fileSortSchema.optional(),
    singleKeyShortcuts: z.boolean().optional(),
    shortcutOverrides: shortcutOverridesSchema.optional(),
    diffNavigationScope: z.enum(['commit', 'file']).optional(),
    appearance: z
      .object({
        theme: z.enum([
          'system',
          'light',
          'paper',
          'mist',
          'dark',
          'midnight',
          'graphite',
          'forest',
          'berry',
          'contrast',
        ]),
        palette: z.enum(['vivid', 'distinct', 'extended']),
        codeFont: z.number().int().min(11).max(18),
        codeRowHeight: z.number().int().min(16).max(36).optional(),
        textWrap: z.enum(['adaptive', 'column', 'off']).optional(),
        textWrapColumn: z.number().int().min(20).max(1000).optional(),
        diffRowSeparators: z.boolean().optional(),
        historyRowSeparators: z.boolean().optional(),
        historyAlternateRows: z.boolean().optional(),
        historyDockCurrentBranch: z.boolean().optional(),
        fileSpacing: z.number().int().min(0).max(8).optional(),
        filePathDisplay: z.enum(['stacked', 'inline', 'name-only']).optional(),
        pullBadgeColor: graphColor.optional(),
        pushBadgeColor: graphColor.optional(),
        currentBranchColor: graphColor.optional(),
        currentRepositoryColor: graphColor.optional(),
        colors: graphColors.optional(),
        mainColors: z.object({ light: graphColor, dark: graphColor }).optional(),
      })
      .optional(),
    language: z.enum(['en', translate('en', 'session.zhCN')]).optional(),
    layout: z
      .object({
        preset: z.enum(['workbench', 'editor']),
        sidebar: z.number().min(40).max(1200),
        details: z.number().min(64).max(1600),
        diff: z.number().min(80).max(1400),
        diffCollapsed: z.boolean().optional(),
        sidebarCollapsed: z.boolean().optional(),
        detailsCollapsed: z.boolean().optional(),
        graph: z.number().min(40).max(800).optional(),
        author: z.number().min(60).max(800),
        date: z.number().min(60).max(800),
        font: z.number().min(10).max(22),
        row: z.number().min(20).max(48),
      })
      .optional(),
    repoId: text.optional(),
    drafts: z.record(z.string().max(128), z.string().max(100000)).optional(),
    views: z
      .record(
        z.string().max(128),
        z.object({
          tagRemote: text.optional(),
          ref: text.optional(),
          checkedRefs: z.array(text).max(10000).optional(),
          expandedRefGroups: z.array(text).max(10000).optional(),
          collapsedSidebarGroups: z.array(text).max(100).optional(),
          search: z.string().max(1000),
          fileHistory: fileHistorySchema.optional(),
          historyFilters: historySearchSchema.optional(),
          selectedOid: text.optional(),
          selectedParent: text.optional(),
          selectedStashOid: text.optional(),
          selectedFile: text.optional(),
          tab: z.enum(['history', 'changes']),
        }),
      )
      .optional(),
  })
  .refine(
    (state) => JSON.stringify(state).length <= 1000000,
    translate('en', 'session.sessionExceedsTheStorageLimit'),
  );

export type SessionState = z.infer<typeof sessionSchema>;
export type LayoutState = Required<NonNullable<SessionState['layout']>>;

export type DiffNavigationScope = NonNullable<SessionState['diffNavigationScope']>;

export type FilePathDisplay = NonNullable<
  NonNullable<SessionState['appearance']>['filePathDisplay']
>;
