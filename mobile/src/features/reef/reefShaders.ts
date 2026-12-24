/**
 * The sky, and the water from the bright surface to the dark deep, with slow light, bubbles going up, and specks that glow
 * where it is dark. `corner` is the window's corner in the sea and `unit` the points on screen for one sea unit.
 */
export const waterShader = `
uniform float2 size;
uniform float2 corner;
uniform float unit;
uniform float t;

const float surfaceAt = 210.0;

float hash(float n) { return fract(sin(n * 12.9898) * 437.585); }

half4 main(float2 p) {
  float2 sea = corner + p / unit;
  float wave = surfaceAt + 5.0 * sin(sea.x * 0.013 + t * 0.9) + 3.0 * sin(sea.x * 0.031 - t * 1.3);
  float3 sky = mix(float3(0.80, 0.93, 1.0), float3(0.97, 0.99, 1.0), clamp(sea.y / surfaceAt, 0.0, 1.0));
  sky = mix(sky, float3(0.53, 0.79, 0.97), smoothstep(0.0, 1100.0, -sea.y));
  float d = max(0.0, sea.y - surfaceAt);

  float3 color = mix(float3(0.76, 0.95, 0.96), float3(0.40, 0.78, 0.88), smoothstep(0.0, 330.0, d));
  color = mix(color, float3(0.19, 0.56, 0.76), smoothstep(260.0, 780.0, d));
  color = mix(color, float3(0.13, 0.23, 0.50), smoothstep(700.0, 1180.0, d));

  float slant = sea.x * 0.0062 + sea.y * 0.0034;
  float rays = sin(slant * 1.7 + t * 0.21) + sin(slant * 3.1 - t * 0.16) + sin(slant * 5.3 + t * 0.29);
  color += smoothstep(0.4, 2.5, rays) * exp(-d / 420.0) * 0.26;
  color += float3(1.0) * exp(-d / 9.0) * 0.35;

  float dark = smoothstep(560.0, 900.0, d);
  if (dark > 0.0) {
    float2 cell = floor(sea / 86.0);
    float n = hash(cell.x * 1.7 + cell.y * 37.3);
    float2 at = (cell + 0.2 + 0.6 * float2(hash(n * 91.0), hash(n * 47.0))) * 86.0 + 9.0 * float2(sin(t * 0.4 + n * 20.0), cos(t * 0.33 + n * 31.0));
    float glow = 0.5 + 0.5 * sin(t * (0.6 + n) + n * 40.0);
    float reach = distance(sea, at);
    color += float3(0.55, 0.95, 0.95) * dark * glow * step(0.35, n) * (smoothstep(3.2, 1.2, reach) * 0.75 + smoothstep(17.0, 0.0, reach) * 0.16);
  }

  for (int i = 0; i < 8; i++) {
    float n = float(i) + 1.0;
    float rise = fract(t * (0.03 + 0.03 * hash(n)) + hash(n * 3.1));
    float across = size.x / unit;
    float2 at = float2(mod(hash(n * 7.7) * across - corner.x, across) + sin(t * 1.2 + n * 2.0) * 7.0, (1.0 - rise) * size.y / unit);
    float r = 3.0 + 6.0 * hash(n * 5.3);
    float reach = distance(p / unit, at);
    float ring = smoothstep(r + 1.0, r, reach) * (0.14 + 0.5 * smoothstep(r - 2.6, r - 0.8, reach));
    color = mix(color, float3(1.0), ring * smoothstep(0.0, 0.08, rise) * smoothstep(20.0, 60.0, d));
  }
  float edge = 1.0 / unit;
  color = mix(sky, color, smoothstep(wave - edge, wave + edge, sea.y));
  return half4(half3(clamp(color, 0.0, 1.0)), 1.0);
}`

/** The sand, warm near the beach and violet in the deep, with ripples of light where the sun still reaches. In sea units. */
export const sandShader = `
uniform float t;

half4 main(float2 sea) {
  float deep = smoothstep(2300.0, 5000.0, sea.x);
  float3 color = mix(float3(0.985, 0.90, 0.72), float3(0.46, 0.44, 0.72), deep);
  float2 q = float2(sea.x * 0.036, sea.y * 0.085);
  float net = sin(q.x * 1.7 + sin(q.y * 0.9 + t * 0.7) * 1.4) + sin(q.x * 1.1 - q.y * 0.8 - t * 0.5);
  color += smoothstep(1.15, 1.95, net) * 0.07 * (1.0 - 0.75 * deep);
  color -= 0.035 * smoothstep(0.75, 1.0, sin(sea.y * 0.085 + 1.6 * sin(sea.x * 0.012)));
  return half4(half3(clamp(color, 0.0, 1.0)), 1.0);
}`

/**
 * Bends a drawing without repainting it. Each pixel looks up where it came from, so the child's marks keep their shape and
 * colour. A fish waves up and down along its length, most at the tail. A drawing that floats sways from side to side.
 */
export const bendShader = `
uniform shader art;
uniform float2 size;
uniform float2 inner;
uniform float beat;
uniform float bend;
uniform float head;
uniform float along;

half4 main(float2 p) {
  float2 from = (p - size * 0.5) / inner + 0.5;
  float reach = max(inner.x, inner.y);
  if (along > 0.5) {
    float back = clamp(head > 0.0 ? 1.0 - from.x : from.x, 0.0, 1.0);
    float wave = sin(beat - back * 3.6) * (0.012 + 0.085 * back * back);
    return art.eval(float2(p.x, p.y - wave * bend * min(reach, inner.x)));
  }
  float down = clamp(from.y, 0.0, 1.0);
  float sway = sin(beat * 0.8 - down * 2.8) * (0.012 + 0.05 * down * down);
  float nod = sin(beat * 0.5 + from.x * 2.6) * 0.012;
  return art.eval(p - float2(sway * bend * reach, nod * bend * reach));
}`
