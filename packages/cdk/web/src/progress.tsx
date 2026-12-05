// A project's cards by column as one segmented bar: finished work on the left, so it reads as progress.
import type { Column } from './types.ts';
import { COLUMN_LABEL, PROGRESS_ORDER } from './util.ts';

export type ColumnCounts = Record<Column, number>;

export const emptyColumns = (): ColumnCounts => ({
  backlog: 0,
  ready: 0,
  in_progress: 0,
  in_review: 0,
  done: 0,
  blocked: 0,
});

export const totalOf = (columns: ColumnCounts): number => PROGRESS_ORDER.reduce((sum, c) => sum + columns[c], 0);

/** Whole percent of cards in Done; 0 for an empty board. */
export const percentDone = (columns: ColumnCounts): number => {
  const total = totalOf(columns);
  return total === 0 ? 0 : Math.round((columns.done / total) * 100);
};

export function ProgressBar(props: { columns: ColumnCounts; label: string; tall?: boolean }) {
  const total = totalOf(props.columns);
  const shown = PROGRESS_ORDER.filter((c) => props.columns[c] > 0);
  const summary = shown.map((c) => `${props.columns[c]} ${COLUMN_LABEL[c].toLowerCase()}`).join(', ');
  return (
    <div
      class={`progress${props.tall ? ' tall' : ''}${total === 0 ? ' none' : ''}`}
      role="img"
      aria-label={`${props.label}: ${total === 0 ? 'no cards' : summary}`}
    >
      {shown.map((c) => (
        <span
          key={c}
          class={`seg col-${c}`}
          style={{ flexGrow: props.columns[c] }}
          title={`${COLUMN_LABEL[c]}: ${props.columns[c]} of ${total}`}
        />
      ))}
    </div>
  );
}

/** The key to the bar, with each column's count. The numbers are text, so nothing depends on telling the colours apart. */
export function ProgressLegend(props: { columns: ColumnCounts }) {
  return (
    <ul class="legend">
      {PROGRESS_ORDER.map((c) => (
        <li key={c} class={props.columns[c] === 0 ? 'zero' : undefined}>
          <span class={`swatch col-${c}`} aria-hidden="true" />
          <span class="legend-n">{props.columns[c]}</span> {COLUMN_LABEL[c]}
        </li>
      ))}
    </ul>
  );
}
