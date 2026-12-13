import { assert, describe, it } from "@effect/vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { Overview, navigate, initial } from "./Overview.tsx";

describe("the local Overview", () => {
  it("renders both languages without an account, preload or external links", () => {
    const cs = renderToStaticMarkup(<Overview locale="cs" />);
    const en = renderToStaticMarkup(<Overview locale="en" />);
    assert.include(cs, "Přehled Organizace");
    assert.include(en, "Organization overview");
    for (const html of [cs, en]) {
      assert.include(html, "Finance");
      assert.include(html, "MausBot");
      assert.notMatch(html, /href=|src=|<form|<iframe|panel-toggle|environment-switcher/);
    }
  });

  it("clears the detail on a change of workspace or a return to the overview", () => {
    const invoice = navigate(initial, "invoice");
    assert.strictEqual(invoice.page, "invoice");
    const switched = navigate(invoice, "studio");
    assert.deepStrictEqual(switched, { workspace: "studio", page: "home" });
    const run = navigate(switched, "run");
    assert.deepStrictEqual(run, { workspace: "studio", page: "run" });
    assert.deepStrictEqual(navigate(run, "home"), switched);
    assert.deepStrictEqual(navigate(run, "atelier"), initial);
  });
});
