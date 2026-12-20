// Works with the Playwright and Puppeteer pages used by the browser checks.
export async function approveWebTransfer(page, label) {
  const sheet = '.transfer-dialog[open]'
  await page.waitForSelector(`${sheet} .transfer-question`)
  const answer = await page.$eval(`${sheet} .transfer-question`, (question) => {
    const operands = question.textContent.match(/\d+/g).map(Number)
    return String(operands[0] + operands[1])
  })
  const choices = `${sheet} .transfer-choices button`
  const answerIndex = await page.$$eval(choices, (buttons, expected) =>
    buttons.findIndex((button) => button.textContent.trim() === expected), answer)
  if (answerIndex === -1) throw new Error(`Missing answer ${answer} in grown-up question`)
  await page.click(`${choices}:nth-of-type(${answerIndex + 1})`)
  await page.waitForSelector(`${sheet} .primary-button`)
  const actual = await page.$eval(`${sheet} .primary-button`, (button) => button.textContent)
  if (actual !== label) throw new Error(`Expected ${label}, got ${actual}`)
  await page.click(`${sheet} .primary-button`)
}
