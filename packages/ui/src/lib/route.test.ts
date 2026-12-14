// @vitest-environment jsdom
import { expect, test } from "vitest"
import { initialLocation, routeUrl } from "./route"

test.each([
  "?view=projects&list=1",
  "?view=projects&project=soporte&issue=iss_00000000000000000000000001",
  "?view=projects&project=soporte&run=run_00000000000000000000000002&layout=timeline&step=a%2Fb%23c&panel=brief",
  "?view=projects&project=soporte&run=run_00000000000000000000000002&layout=graph&step=dev&panel=transcript&visit=stp_00000000000000000000000003&session=ses_00000000000000000000000004",
  "?view=reviews&run=run_00000000000000000000000002&layout=graph&step=test&panel=command",
  "?view=prs&pr=owner%2Frepo%231&tab=files&commit=abc",
  "?view=inbox&tab=resolved&decision=dec_00000000000000000000000003",
  "?view=learnings&tab=approved&learning=lrn_00000000000000000000000001",
  "?view=flows&tab=profile&def=def_00000000000000000000000001",
  "?view=flows&tab=role&def=def_00000000000000000000000002&version=3&archived=1",
  "?view=settings",
  "?view=connections",
])("se puede abrir en otro dispositivo %s", url => {
  expect(routeUrl(initialLocation(true, url))).toBe(url)
})

test("solo viaja la selección visible y se descartan ids y pestañas inválidos", () => {
  const loc = initialLocation(false, "?view=projects&project=demo&run=bad&tab=bad")
  expect(loc.runId).toBeNull()
  expect(loc.tab).toBe("operation")
  expect(routeUrl({ ...loc, module: "connections" })).toBe("?view=connections")
})
