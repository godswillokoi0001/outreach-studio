"use client";

import type { ReactNode } from "react";

export type DataColumn<T> = {
  key: string;
  header: string;
  render: (row: T) => ReactNode;
  /** Desktop column width, e.g. "120px" or "28%". */
  width?: string;
  align?: "right";
  /** Keep this column off the phone card (long ids, redundant values). */
  hideOnMobile?: boolean;
  /** Phone card headline (defaults to the first column). */
  primary?: boolean;
  /** Phone card one-line detail under the headline. */
  secondary?: boolean;
  /** Compact right-aligned value on the phone card headline. */
  side?: boolean;
  /** Label/value pair in the phone card metadata line. */
  meta?: boolean;
};

/**
 * One data set, two honest layouts.
 *
 * Phones (< 1024px) get a divided list of white rows — never a horizontally
 * scrolled multi-column table. Desktop gets a properly proportioned table with
 * fixed widths, aligned headers and row hover states.
 */
export function ResponsiveDataList<T>({
  rows,
  columns,
  getKey,
  empty,
  ariaLabel,
  onRowClick,
  leading,
  actions,
}: {
  rows: T[];
  columns: DataColumn<T>[];
  getKey: (row: T, index: number) => string;
  empty?: ReactNode;
  ariaLabel?: string;
  onRowClick?: (row: T) => void;
  /** Row control shown before the headline on a phone (a checkbox, avatar…). */
  leading?: (row: T) => ReactNode;
  /** At most two tap targets shown at the end of a phone row. */
  actions?: (row: T) => ReactNode;
}) {
  if (rows.length === 0) return <>{empty ?? null}</>;

  const primaryColumn = columns.find((column) => column.primary) ?? columns[0];
  const mobileColumns = columns.filter((column) => !column.hideOnMobile);

  return (
    <div className="dl w-full min-w-0">
      <div className="dl-list mobile-only">
        {rows.map((row, index) => {
          const key = getKey(row, index);
          const side = mobileColumns.filter((column) => column.side);
          const meta = mobileColumns.filter(
            (column) => column.meta && column !== primaryColumn,
          );
          const secondary = mobileColumns.find((column) => column.secondary);
          const content = (
            <>
              {leading ? <span className="dl-row-leading">{leading(row)}</span> : null}
              <span className="dl-row-main">
                <span className="dl-row-top">
                  <span className="dl-row-title">{primaryColumn.render(row)}</span>
                  {side.map((column) => (
                    <span className="dl-row-side" key={column.key}>
                      {column.render(row)}
                    </span>
                  ))}
                </span>
                {secondary ? <span className="dl-row-sub">{secondary.render(row)}</span> : null}
                {meta.length > 0 ? (
                  <span className="dl-row-meta">
                    {meta.map((column) => (
                      <span className="dl-row-meta-item" key={column.key}>
                        <span className="dl-row-meta-label">{column.header}</span>
                        <span className="dl-row-meta-value">{column.render(row)}</span>
                      </span>
                    ))}
                  </span>
                ) : null}
              </span>
              {actions ? <span className="dl-row-actions">{actions(row)}</span> : null}
            </>
          );
          return onRowClick ? (
            <button
              key={key}
              type="button"
              className="dl-row"
              onClick={() => onRowClick(row)}
              aria-label={ariaLabel}
            >
              {content}
            </button>
          ) : (
            <div key={key} className="dl-row">
              {content}
            </div>
          );
        })}
      </div>

      <div className="table-wrap desktop-only">
        <table className="dl-table">
          <thead>
            <tr>
                              {columns.map((column) => (
                  <th
                    key={column.key}
                    className={column.align === "right" ? "num" : undefined}
                    style={column.width ? { width: column.width } : undefined}
                  >
                    {column.header}
                  </th>
                ))}
                {actions ? <th aria-hidden="true" /> : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={getKey(row, index)} onClick={onRowClick ? () => onRowClick(row) : undefined}>
                {columns.map((column) => (
                  <td
                    key={column.key}
                    className={column.align === "right" ? "num" : undefined}
                    style={column.align === "right" ? { whiteSpace: "nowrap" } : undefined}
                  >
                    {column.render(row)}
                  </td>
                ))}
                {actions ? <td className="dl-actions-cell">{actions(row)}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
