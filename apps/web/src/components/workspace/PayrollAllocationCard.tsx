"use client";

import { useEffect, useRef, type ReactNode } from "react";

/**
 * One payroll allocation as a card. Its header is the control: a large target that
 * works with a click, a tap, or Enter and Space, and opens the card's details, where
 * the allocation's Claim PDA, transaction and recovery action live.
 *
 * A link to a card (`#allocation-…`, as the recovery queue uses) opens it: the
 * browser scrolls to a <details> whose own id is the target but leaves it closed.
 */
export function PayrollAllocationCard({
  id,
  defaultOpen = false,
  header,
  children
}: {
  id: string;
  /** Cards that need the administrator's attention start open. */
  defaultOpen?: boolean;
  header: ReactNode;
  children: ReactNode;
}) {
  const card = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const openWhenTargeted = () => {
      if (card.current && window.location.hash === `#${id}`) card.current.open = true;
    };
    openWhenTargeted();
    window.addEventListener("hashchange", openWhenTargeted);
    return () => window.removeEventListener("hashchange", openWhenTargeted);
  }, [id]);

  return (
    <details className="payroll-allocation-card" id={id} open={defaultOpen} ref={card}>
      <summary className="payroll-allocation-card__head">
        {header}
        <span className="payroll-allocation-card__toggle" aria-hidden="true" />
      </summary>
      <div className="payroll-allocation-card__body">{children}</div>
    </details>
  );
}
