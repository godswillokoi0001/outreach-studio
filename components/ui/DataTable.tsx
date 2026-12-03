"use client";

import type { ReactNode } from "react";
import { ResponsiveDataList, type DataColumn } from "./ResponsiveDataList";

export type DataTableColumn<T> = DataColumn<T>;

/**
 * The one table shell.
 *
 * A hairline-bordered white surface, an optional toolbar row, the responsive
 * table/list body, and a pagination footer — so every screen gets the same
 * geometry and phones never render a raw multi-column table.
 */
export function DataTable<T>({
  columns,
  rows,
  getKey,
  empty,
  ariaLabel,
  toolbar,
  footer,
  leading,
  actions,
  onRowClick,
  className,
}: {
  columns: DataTableColumn<T>[];
  rows: T[];
  getKey: (row: T, index: number) => string;
  empty?: ReactNode;
  ariaLabel?: string;
  toolbar?: ReactNode;
  footer?: ReactNode;
  leading?: (row: T) => ReactNode;
  actions?: (row: T) => ReactNode;
  onRowClick?: (row: T) => void;
  className?: string;
}) {
  return (
    <div className={`dt${className ? ` ${className}` : ""}`}>
      {toolbar ? <div className="dt-toolbar">{toolbar}</div> : null}
      {rows.length === 0 ? (
        <div className="dt-empty">{empty}</div>
      ) : (
        <ResponsiveDataList
          rows={rows}
          columns={columns}
          getKey={getKey}
          ariaLabel={ariaLabel}
          leading={leading}
          actions={actions}
          onRowClick={onRowClick}
        />
      )}
      {footer ? <div className="dt-foot">{footer}</div> : null}
    </div>
  );
}
