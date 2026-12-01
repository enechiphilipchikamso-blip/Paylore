import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PayrollAllocationCard } from "./PayrollAllocationCard";

function render(defaultOpen?: boolean) {
  return renderToStaticMarkup(
    <PayrollAllocationCard
      id="allocation-abc"
      defaultOpen={defaultOpen}
      header={<span>QA Contributor B — 10 USDC</span>}
    >
      <p>Claim PDA details</p>
    </PayrollAllocationCard>
  );
}

describe("PayrollAllocationCard", () => {
  it("makes the header the control of a card and keeps the allocation id as the link target", () => {
    const html = render();

    expect(html).toContain('<details class="payroll-allocation-card" id="allocation-abc"');
    expect(html).toMatch(/<summary class="payroll-allocation-card__head">.*QA Contributor B — 10 USDC.*<\/summary>/);
    expect(html).toMatch(/<\/summary><div class="payroll-allocation-card__body"><p>Claim PDA details<\/p><\/div>/);
  });

  it("starts closed, and open only when the allocation needs attention", () => {
    expect(render()).not.toContain("open");
    expect(render(false)).not.toContain("open");
    expect(render(true)).toContain('open=""');
  });

  it("hides the toggle glyph from assistive technology so the header reads as its content", () => {
    expect(render()).toContain('<span class="payroll-allocation-card__toggle" aria-hidden="true"></span>');
  });
});
