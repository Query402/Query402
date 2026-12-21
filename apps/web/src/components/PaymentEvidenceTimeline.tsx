import React from "react";
import type { Query402Receipt } from "@query402/shared";
import { buildPaymentEvidenceTimeline } from "../lib/receipt.js";

export interface PaymentEvidenceTimelineProps {
  receipt?: Query402Receipt | null;
  now?: Date | number;
}

export default function PaymentEvidenceTimeline({
  receipt = null,
  now = Date.now()
}: PaymentEvidenceTimelineProps) {
  const timeline = buildPaymentEvidenceTimeline(receipt, now);
  return (
    <ol
      className="payment-evidence-timeline"
      data-testid="payment-evidence-timeline"
      aria-label="Payment evidence timeline"
    >
      {timeline.map((entry) => (
        <li
          key={entry.id}
          className={`payment-evidence-timeline-item payment-evidence-timeline-item--${entry.status}`}
          data-status={entry.status}
        >
          <span className="payment-evidence-timeline-label">{entry.label}</span>
          <time
            className="payment-evidence-timeline-time"
            dateTime={entry.timestamp ?? undefined}
          >
            {entry.timestamp ?? "missing time"}
          </time>
          <span className="payment-evidence-timeline-detail">{entry.detail}</span>
        </li>
      ))}
    </ol>
  );
}

export { PaymentEvidenceTimeline };
export const EvidenceTimeline = PaymentEvidenceTimeline;
