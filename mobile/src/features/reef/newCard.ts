// The cutout a grown-up just approved on the paper screen. The reef shows it arriving once, on its next visit.
let approved: string | undefined

export function announceNewCard(id: string) {
  approved = id
}

export function takeNewCard() {
  const id = approved
  approved = undefined
  return id
}
