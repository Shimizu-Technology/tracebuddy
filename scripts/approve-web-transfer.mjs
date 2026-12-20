// Works with the Playwright and Puppeteer pages used by the browser checks.
export async function approveWebTransfer(page, label) {
  const sheet = '.transfer-dialog[open]'
  await page.waitForSelector(`${sheet} .transfer-question`)
  const answer = await page.$eval(`${sheet} .transfer-question`, (question) => {
    const operands = question.textContent.match(/\d+/g).map(Number)
    return String(operands[0] + operands[1])
  })
  await page.evaluate(({ sheet, answer }) => {
    [...document.querySelectorAll(`${sheet} .transfer-choices button`)].find((button) => button.textContent === answer).click()
  }, { sheet, answer })
  await page.waitForSelector(`${sheet} .primary-button`)
  const actual = await page.$eval(`${sheet} .primary-button`, (button) => button.textContent)
  if (actual !== label) throw new Error(`Expected ${label}, got ${actual}`)
  await page.click(`${sheet} .primary-button`)
}
