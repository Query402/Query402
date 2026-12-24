import { useRef, type KeyboardEvent } from "react";
import { AlertTriangle, Keyboard, ShieldCheck } from "lucide-react";
import type { QueryMode } from "@query402/shared";
import {
  comparisonOptionId,
  handleProviderComparisonKey,
  type ProviderComparisonResult,
  type ProviderComparisonRow
} from "../lib/providerComparison.js";

export interface ProviderComparisonPanelProps {
  mode: QueryMode;
  comparison: ProviderComparisonResult;
  selectedProviderId: string | null;
  focusedProviderId: string | null;
  announcement: string;
  onFocusChange: (providerId: string | null) => void;
  onTransfer: (providerId: string) => void;
}

const modeLabels: Record<QueryMode, string> = {
  search: "Search",
  news: "News",
  scrape: "Scrape"
};

export default function ProviderComparisonPanel({
  mode,
  comparison,
  selectedProviderId,
  focusedProviderId,
  announcement,
  onFocusChange,
  onTransfer
}: ProviderComparisonPanelProps) {
  const optionRefs = useRef(new Map<string, HTMLLIElement>());
  const { rows, totalMatching, truncated, skipped, unknownRowCount } = comparison;
  const activeProviderId = focusedProviderId ?? rows[0]?.id ?? null;
  const hintId = "provider-comparison-hint";

  function moveFocus(event: KeyboardEvent<HTMLLIElement>, row: ProviderComparisonRow) {
    const result = handleProviderComparisonKey({
      rows,
      focusedProviderId: row.id,
      key: event.key
    });

    if (result.action === "transfer") {
      event.preventDefault();
      onTransfer(row.id);
      return;
    }

    if (result.action === "clear") {
      event.preventDefault();
      onFocusChange(null);
      return;
    }

    if (result.focusedProviderId && result.focusedProviderId !== row.id) {
      event.preventDefault();
      onFocusChange(result.focusedProviderId);
      optionRefs.current.get(result.focusedProviderId)?.focus();
    }
  }

  return (
    <section className="provider-compare" aria-labelledby="provider-comparison-heading">
      <div className="provider-compare-head">
        <h3 id="provider-comparison-heading">
          <ShieldCheck size={14} /> Provider capability comparison
        </h3>
        <span className="provider-compare-scope">
          {modeLabels[mode]} mode · showing {rows.length} of {totalMatching}
        </span>
      </div>

      <p className="provider-compare-hint" id={hintId}>
        <Keyboard size={12} /> Use the arrow keys or Home/End to review providers, then Enter to put
        one in the query form. Selecting a provider never sends a payment.
      </p>

      {rows.length === 0 ? (
        <p className="empty-note">
          No providers with published metadata support {modeLabels[mode]} mode.
        </p>
      ) : (
        <ul
          className="provider-compare-list"
          role="listbox"
          aria-label={`Providers supporting ${modeLabels[mode]} mode`}
          aria-describedby={hintId}
          aria-orientation="vertical"
        >
          {rows.map((row) => {
            const isSelected = row.id === selectedProviderId;
            const isActive = row.id === activeProviderId;

            return (
              <li
                key={row.id}
                id={comparisonOptionId(row.id)}
                ref={(element) => {
                  if (element) {
                    optionRefs.current.set(row.id, element);
                  } else {
                    optionRefs.current.delete(row.id);
                  }
                }}
                role="option"
                aria-selected={isSelected}
                tabIndex={isActive ? 0 : -1}
                className={[
                  "provider-compare-option",
                  isSelected ? "selected" : "",
                  isActive ? "active" : "",
                  row.unknownFields.length > 0 ? "has-unknown" : ""
                ]
                  .filter(Boolean)
                  .join(" ")}
                data-provider-id={row.id}
                data-unknown-fields={row.unknownFields.join(" ") || undefined}
                onFocus={() => onFocusChange(row.id)}
                onKeyDown={(event) => moveFocus(event, row)}
                onClick={() => onFocusChange(row.id)}
              >
                <div className="provider-compare-option-head">
                  <span className="provider-compare-name">{row.nameLabel}</span>
                  <span className="provider-compare-price">{row.priceLabel}</span>
                </div>

                <div className="provider-compare-meta">
                  <span>Reliability: {row.reliabilityLabel}</span>
                  <span>Payment: {row.paymentLabel}</span>
                  <span>Status: {row.enabledLabel}</span>
                </div>

                <ul className="provider-compare-features" aria-label="Supported features">
                  {row.features.map((feature) => (
                    <li
                      key={feature.id}
                      className={feature.known ? "feature" : "feature feature--unknown"}
                      data-unknown={feature.known ? undefined : "true"}
                    >
                      {feature.label}
                    </li>
                  ))}
                </ul>

                {isSelected ? (
                  <span className="provider-compare-current">In query form</span>
                ) : null}

                {row.unknownFields.length > 0 ? (
                  <p className="provider-compare-unknown">
                    <AlertTriangle size={11} /> Unknown: {row.unknownFields.join(", ")}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <div className="provider-compare-actions">
        <button
          type="button"
          className="ghost-btn provider-compare-transfer"
          onClick={() => {
            if (activeProviderId) {
              onTransfer(activeProviderId);
            }
          }}
          disabled={!activeProviderId}
          data-testid="provider-comparison-transfer"
        >
          Use in query form
        </button>
        <span className="provider-compare-note">
          Fills the provider field only — no query is run until you press Run paid query.
        </span>
      </div>

      {truncated ? (
        <p className="provider-compare-note">
          Comparison is bounded to {rows.length} providers; {totalMatching - rows.length} more
          support {modeLabels[mode]} mode.
        </p>
      ) : null}

      {skipped.length > 0 ? (
        <p className="provider-compare-note">
          {skipped.length} catalog entr{skipped.length === 1 ? "y" : "ies"} skipped (missing stable
          id or mode).
        </p>
      ) : null}

      {unknownRowCount > 0 ? (
        <p className="provider-compare-note">
          {unknownRowCount} of {rows.length} compared provider(s) have unpublished metadata, shown
          as unknown.
        </p>
      ) : null}

      <p className="provider-compare-announcement" role="status" aria-live="polite">
        {announcement}
      </p>
    </section>
  );
}
