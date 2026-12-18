import assert from 'node:assert/strict'
import { createCameraGrantLedger } from '../mobile/modules/tracebuddy-ar/src/cameraGrantLedger'
import type { GrantEffect } from '../mobile/modules/tracebuddy-ar/src/cameraGrantLedger'

// The camera owner (#93): one session at a time, and only a stop acknowledgement from the exact generation
// being released lets the next one start. Synthetic clients only: "preview" is the ordinary camera on On
// paper, "ar" is the private Stick to paper view.

const grants = (effects: GrantEffect[]) => effects.filter((effect) => effect.type === 'grant')
const releases = (effects: GrantEffect[]) => effects.filter((effect) => effect.type === 'release')

// 1. Switching tools: the AR view asks while the preview holds the camera. AR starts only after the preview's
//    stop acknowledgement.
{
  const ledger = createCameraGrantLedger()
  const preview = ledger.request('preview')
  assert.deepEqual(preview.effects, [{ type: 'grant', generation: preview.generation, client: 'preview' }])
  const ar = ledger.request('ar')
  assert.deepEqual(ar.effects, [{ type: 'release', generation: preview.generation, client: 'preview' }], 'the preview is asked to stop')
  assert.equal(ledger.holder()?.client, 'preview', 'and still holds the camera until it says it stopped')
  assert.deepEqual(ledger.acknowledge(preview.generation, true), [{ type: 'grant', generation: ar.generation, client: 'ar' }])
  // Coming back: the preview asks again before the AR view has gone.
  const back = ledger.request('preview')
  assert.deepEqual(releases(back.effects).map((effect) => effect.client), ['ar'])
  assert.deepEqual(grants(ledger.acknowledge(ar.generation, true)).map((effect) => effect.generation), [back.generation])
}

// 2. A late acknowledgement can't authorize anyone: after the waiting request was cancelled, after a newer
//    release began, a repeated one, one for a generation never released, and one for the waiting request.
{
  const ledger = createCameraGrantLedger()
  const first = ledger.request('preview')
  const ar = ledger.request('ar')
  assert.deepEqual(ledger.relinquish(ar.generation), [], 'cancel while waiting')
  assert.deepEqual(ledger.acknowledge(first.generation, true), [], 'the stop arrives late: nobody is waiting, nobody starts')
  assert.equal(ledger.holder(), null)
  assert.deepEqual(ledger.acknowledge(first.generation, true), [], 'a repeated acknowledgement does nothing')

  const again = ledger.request('preview')
  assert.equal(grants(again.effects).length, 1)
  assert.deepEqual(ledger.acknowledge(again.generation, true), [], 'an unsolicited stop (no release asked) is ignored')
  const ar2 = ledger.request('ar')
  assert.deepEqual(ledger.acknowledge(ar2.generation, true), [], 'the waiting request can\'t acknowledge for the holder')
  assert.deepEqual(ledger.acknowledge(first.generation, true), [], 'nor can an older generation of the same client')
  assert.equal(ledger.holder()?.generation, again.generation)
  assert.equal(grants(ledger.acknowledge(again.generation, true))[0]?.generation, ar2.generation)
}

// 3. Rapid switching: many requests while the holder is stopping. Only the newest request starts, after
//    the one stop, and each client's superseded requests never start.
{
  const ledger = createCameraGrantLedger()
  const held = ledger.request('preview')
  const asks = [ledger.request('ar'), ledger.request('preview'), ledger.request('ar'), ledger.request('preview')]
  assert.equal(asks.flatMap((ask) => releases(ask.effects)).length, 1, 'one release, however many taps')
  assert.deepEqual(ledger.waiting(), [asks[2].generation, asks[3].generation], 'one waiting request per client')
  const granted = grants(ledger.acknowledge(held.generation, true))
  assert.deepEqual(granted.map((effect) => effect.generation), [asks[3].generation], 'the newest intent wins')
  assert.deepEqual(ledger.relinquish(asks[0].generation), [], 'a superseded generation has nothing to give back')
}

// 4. A failed stop blocks everyone until Retry succeeds. Relinquishing the stuck holder doesn't unblock it.
{
  const ledger = createCameraGrantLedger()
  const ar = ledger.request('ar')
  const preview = ledger.request('preview')
  assert.deepEqual(ledger.acknowledge(ar.generation, false), [{ type: 'stuck', generation: ar.generation, client: 'ar' }])
  assert.equal(ledger.holder()?.phase, 'stuck')
  assert.deepEqual(ledger.relinquish(ar.generation), [], 'still not stopped')
  assert.deepEqual(ledger.acknowledge(ar.generation, true), [], 'a stop that wasn\'t asked for after the failure doesn\'t count')
  assert.deepEqual(ledger.retry(), [{ type: 'release', generation: ar.generation, client: 'ar' }])
  assert.deepEqual(ledger.retry(), [], 'retry is single flight')
  assert.deepEqual(ledger.acknowledge(ar.generation, false).map((effect) => effect.type), ['stuck'], 'and can fail again')
  // The screen's Try again is a fresh request: it asks the stuck holder to stop once more.
  const again = ledger.request('preview')
  assert.deepEqual(again.effects, [{ type: 'release', generation: ar.generation, client: 'ar' }])
  assert.deepEqual(ledger.waiting(), [again.generation], 'replacing the earlier request')
  assert.deepEqual(grants(ledger.acknowledge(ar.generation, true)).map((effect) => effect.generation), [again.generation])
  assert.deepEqual(ledger.relinquish(preview.generation), [], 'the replaced request never starts')
}

// 5. Permission lost on return from Settings: the newest client is granted, rechecks permission, can't start
//    and gives the grant straight back. The older waiting client is granted next.
{
  const ledger = createCameraGrantLedger()
  const ar = ledger.request('ar')
  const preview = ledger.request('preview')
  const calibration = ledger.request('calibration')
  assert.equal(grants(ledger.acknowledge(ar.generation, true))[0]?.client, 'calibration')
  assert.deepEqual(releases(ledger.relinquish(calibration.generation)).map((effect) => effect.client), ['calibration'])
  assert.deepEqual(grants(ledger.acknowledge(calibration.generation, true)).map((effect) => effect.generation), [preview.generation])
}

// 6. Fault injection: random requests, cancellations, acknowledgements (late, repeated, failed, never) and
//    retries. Clients start a session on grant and stop it only when they acknowledge success. Invariant: a
//    grant never happens while any session is still running, and only the client's latest request is granted.
{
  let seed = 93
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  const clients = ['preview', 'ar', 'calibration']
  for (let run = 0; run < 400; run += 1) {
    const ledger = createCameraGrantLedger()
    const running = new Set<number>()
    const latest = new Map<string, number>()
    const releasing = new Set<number>()
    const everGenerations: number[] = []
    let granted = 0
    const apply = (effects: GrantEffect[]) => {
      for (const effect of effects) {
        if (effect.type === 'grant') {
          assert.equal(running.size, 0, `run ${run}: granted ${effect.generation} while ${[...running]} still runs`)
          assert.equal(latest.get(effect.client), effect.generation, `run ${run}: a superseded request was granted`)
          granted += 1
          if (random() < 0.15) apply(ledger.relinquish(effect.generation)) // lost permission: give it back unstarted
          else running.add(effect.generation)
        }
        if (effect.type === 'release') releasing.add(effect.generation)
        if (effect.type === 'stuck') releasing.delete(effect.generation)
      }
    }
    for (let step = 0; step < 60; step += 1) {
      const roll = random()
      const client = clients[Math.floor(random() * clients.length)]
      if (roll < 0.3) {
        const ask = ledger.request(client)
        latest.set(client, ask.generation)
        everGenerations.push(ask.generation)
        apply(ask.effects)
      } else if (roll < 0.45) {
        const generation = latest.get(client)
        if (generation !== undefined) apply(ledger.relinquish(generation))
      } else if (roll < 0.75 && releasing.size > 0) {
        const generation = [...releasing][Math.floor(random() * releasing.size)]
        const stopped = random() < 0.8
        if (stopped) {
          running.delete(generation)
          releasing.delete(generation)
        }
        apply(ledger.acknowledge(generation, stopped))
      } else if (roll < 0.85 && everGenerations.length > 0) {
        // A late or bogus acknowledgement for any generation: the session it names keeps running.
        const generation = everGenerations[Math.floor(random() * everGenerations.length)]
        if (!releasing.has(generation)) apply(ledger.acknowledge(generation, true))
      } else if (roll < 0.95) {
        apply(ledger.retry())
      }
      const holder = ledger.holder()
      assert.ok(running.size <= 1, `run ${run}: two sessions`)
      if (running.size === 1) assert.equal(holder?.generation, [...running][0], `run ${run}: a running session lost its holder record`)
    }
    assert.ok(granted > 0)
  }
}

// 7. Queued delivery (#93 review): the native coordinator delivers effects on a later main-queue turn, so it
//    checks each one against the ledger at delivery (isCurrent). A is granted, B asks before A hears: A must
//    never start, and B still waits for A's stop acknowledgement. Stale, premature and repeated releases name
//    nobody. tests/CameraGrantLedgerCheck.swift runs the same orderings against the Swift ledger.
{
  const ledger = createCameraGrantLedger()
  const a = ledger.request('a')
  const queued = [...a.effects]
  const b = ledger.request('b')
  queued.push(...b.effects)
  assert.deepEqual(queued.map((effect) => effect.type), ['grant', 'release'])
  assert.equal(ledger.isCurrent(queued[0]), false, 'A\'s grant is stale by the time it is delivered: A never starts')
  assert.equal(ledger.isCurrent(queued[1]), true, 'A is still asked to stop')
  assert.deepEqual(ledger.holder(), { generation: a.generation, client: 'a', phase: 'releasing' }, 'B waits for A\'s acknowledgement')
  const granted = ledger.acknowledge(a.generation, true)
  assert.deepEqual(granted, [{ type: 'grant', generation: b.generation, client: 'b' }])
  assert.equal(ledger.isCurrent(granted[0]), true)
  assert.equal(ledger.isCurrent(queued[1]), false, 'a repeated release for A no longer names anyone')
  assert.equal(ledger.isCurrent({ type: 'release', generation: b.generation, client: 'b' }), false, 'a premature release for B (never asked) is ignored')
  assert.equal(ledger.isCurrent({ type: 'grant', generation: b.generation, client: 'a' }), false, 'nor a grant naming the wrong client')
  // A failed stop, then Try again: the first stuck notice is stale once the retry is under way.
  const c = ledger.request('a')
  const release = c.effects[0]
  const stuck = ledger.acknowledge(b.generation, false)[0]
  const retried = ledger.retry()[0]
  assert.equal(ledger.isCurrent(stuck), false)
  assert.equal(ledger.isCurrent(release), true, 'the retried release is the same request')
  assert.deepEqual(retried, release)
}

// 8. Fault injection with queued delivery: effects wait in a queue and are delivered in order at random
//    moments, interleaved with new requests, cancellations, acknowledgements and retries. Delivery applies
//    only current effects. Invariant: nothing starts while another session runs, and a client starts only the
//    generation the ledger still grants it.
{
  let seed = 137
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  const clients = ['preview', 'ar', 'calibration']
  let started = 0
  let skipped = 0
  for (let run = 0; run < 400; run += 1) {
    const ledger = createCameraGrantLedger()
    const queue: GrantEffect[] = []
    const running = new Set<number>()
    const releasing = new Set<number>()
    const latest = new Map<string, number>()
    const deliver = () => {
      const effect = queue.shift()
      if (!effect) return
      if (!ledger.isCurrent(effect)) {
        skipped += 1
        return
      }
      if (effect.type === 'grant') {
        assert.equal(running.size, 0, `run ${run}: ${effect.generation} started while ${[...running]} runs`)
        assert.deepEqual(ledger.holder(), { generation: effect.generation, client: effect.client, phase: 'granted' })
        running.add(effect.generation)
        started += 1
      }
      if (effect.type === 'release') releasing.add(effect.generation)
    }
    for (let step = 0; step < 80; step += 1) {
      const roll = random()
      const client = clients[Math.floor(random() * clients.length)]
      if (roll < 0.3) {
        const ask = ledger.request(client)
        latest.set(client, ask.generation)
        queue.push(...ask.effects)
      } else if (roll < 0.4) {
        const generation = latest.get(client)
        if (generation !== undefined) queue.push(...ledger.relinquish(generation))
      } else if (roll < 0.6 && releasing.size > 0) {
        const generation = [...releasing][Math.floor(random() * releasing.size)]
        releasing.delete(generation)
        const stopped = random() < 0.85
        if (stopped) running.delete(generation)
        queue.push(...ledger.acknowledge(generation, stopped))
      } else if (roll < 0.65) {
        queue.push(...ledger.retry())
      } else {
        deliver()
      }
      assert.ok(running.size <= 1, `run ${run}: two sessions`)
    }
  }
  assert.ok(started > 0 && skipped > 0, 'the runs both started sessions and dropped stale deliveries')
}

console.log('camera grant checks passed')
