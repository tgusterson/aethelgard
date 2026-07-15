import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { renderEmphasis } from "./render-emphasis";

function render(text: string): string {
  return renderToStaticMarkup(<>{renderEmphasis(text)}</>);
}

describe("renderEmphasis", () => {
  it("renders a single emphasized word as real italic markup, not literal asterisks", () => {
    const html = render("If they're smart, they'll wait. If they're *Vaelen's* smart, they won't.");
    expect(html).toBe(
      "If they&#x27;re smart, they&#x27;ll wait. If they&#x27;re <em>Vaelen&#x27;s</em> smart, they won&#x27;t."
    );
    expect(html).not.toContain("*");
  });

  it("renders bold spans as real strong markup", () => {
    const html = render('The seam-mouth opens. **"The seal requires seven."**');
    expect(html).toBe("The seam-mouth opens. <strong>&quot;The seal requires seven.&quot;</strong>");
    expect(html).not.toContain("*");
  });

  it("leaves plain prose with no emphasis markers completely untouched", () => {
    const html = render("You press your palm against the door.");
    expect(html).toBe("You press your palm against the door.");
  });

  it("handles multiple emphasis spans in one paragraph", () => {
    const html = render("She was *never* going to say **yes**.");
    expect(html).toBe("She was <em>never</em> going to say <strong>yes</strong>.");
  });
});
