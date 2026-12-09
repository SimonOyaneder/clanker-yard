import { expect, test } from "vitest"
import { addRoute, draftOfRouting, moveRoute, routingOf, routingProblem, sameRouting, unreachable } from "./profile-routing"

test("ida y vuelta: el tope vacío es sin tope y los espacios no cuentan como cambio", () => {
  const draft = draftOfRouting([{ profile: "medio", maxUsage: 80 }, { profile: "eco", maxUsage: null }])

  expect(draft).toEqual([{ profile: "medio", maxUsage: "80" }, { profile: "eco", maxUsage: "" }])
  expect(routingOf(draft)).toEqual([{ profile: "medio", maxUsage: 80 }, { profile: "eco", maxUsage: null }])
  expect(sameRouting(draft, [{ profile: "medio", maxUsage: " 80 " }, { profile: "eco", maxUsage: "" }])).toBe(true)
  expect(sameRouting(null, [])).toBe(false)
  expect(routingOf(null)).toBeNull()
})

test("dice qué corregir: fila sin perfil, perfil repetido, tope fuera de 1 a 100 o lista vacía", () => {
  expect(routingProblem(null)).toBeUndefined()
  expect(routingProblem([])).toMatch(/al menos un perfil/)
  expect(routingProblem([{ profile: null, maxUsage: "" }])).toMatch(/Elige el perfil/)
  expect(routingProblem([{ profile: "a", maxUsage: "50" }, { profile: "a", maxUsage: "" }])).toMatch(/dos veces/)
  for (const bad of ["0", "101", "7.5", "abc"]) expect(routingProblem([{ profile: "a", maxUsage: bad }])).toMatch(/1 a 100/)
  expect(routingProblem([{ profile: "a", maxUsage: "100" }, { profile: "b", maxUsage: "" }])).toBeUndefined()
})

test("agregar le pone tope a la última fila si no tenía, y avisa de las filas a las que nunca se llega", () => {
  const added = addRoute([{ profile: "a", maxUsage: "" }], ["a", "b", "c"])

  expect(added).toEqual([{ profile: "a", maxUsage: "80" }, { profile: "b", maxUsage: "" }])
  expect(addRoute([{ profile: "a", maxUsage: "60" }], ["a"])).toEqual([{ profile: "a", maxUsage: "60" }, { profile: null, maxUsage: "" }])
  expect(unreachable(added)).toEqual([])
  expect(unreachable([{ profile: "a", maxUsage: "" }, { profile: "b", maxUsage: "50" }, { profile: "c", maxUsage: "" }])).toEqual(["b", "c"])
})

test("mover una fila no se sale de la lista", () => {
  const rows = [{ profile: "a", maxUsage: "" }, { profile: "b", maxUsage: "" }]

  expect(moveRoute(rows, 0, 1).map((r) => r.profile)).toEqual(["b", "a"])
  expect(moveRoute(rows, 0, -1).map((r) => r.profile)).toEqual(["a", "b"])
})
