/** The water: depth, slow light from the surface, ripples of light on the sand, and bubbles going up. */
export const waterShader = `
uniform float2 size;
uniform float t;

float hash(float n) { return fract(sin(n * 12.9898) * 437.585); }

half4 main(float2 p) {
  float2 uv = p / size;
  float3 color = mix(float3(0.80, 0.95, 0.98), float3(0.47, 0.82, 0.92), smoothstep(0.0, 0.5, uv.y));
  color = mix(color, float3(0.25, 0.63, 0.80), smoothstep(0.42, 1.0, uv.y));

  float slant = (p.x + p.y * 0.42) / size.y;
  float rays = sin(slant * 4.6 + t * 0.21) + sin(slant * 8.7 - t * 0.16) + sin(slant * 13.9 + t * 0.29);
  color += smoothstep(0.5, 2.5, rays) * pow(1.0 - uv.y, 1.2) * 0.24;

  float surface = 0.035 + 0.012 * sin(uv.x * 11.0 + t * 0.9) + 0.008 * sin(uv.x * 23.0 - t * 1.3);
  color = mix(float3(0.94, 0.99, 1.0), color, smoothstep(surface - 0.006, surface + 0.008, uv.y));

  float floorAt = 0.885 + 0.020 * sin(uv.x * 5.2 + 0.7) + 0.009 * sin(uv.x * 12.6);
  float2 q = float2(p.x / size.y * 9.0, uv.y * 26.0);
  float net = sin(q.x * 1.7 + sin(q.y * 0.9 + t * 0.7) * 1.4) + sin(q.x * 1.1 - q.y * 0.8 - t * 0.5);
  float3 sand = mix(float3(1.0, 0.925, 0.76), float3(0.93, 0.80, 0.62), smoothstep(floorAt, 1.05, uv.y));
  sand += smoothstep(1.15, 1.95, net) * 0.10;
  color = mix(color, sand, smoothstep(floorAt - 0.003, floorAt + 0.004, uv.y));

  for (int i = 0; i < 9; i++) {
    float n = float(i) + 1.0;
    float rise = fract(t * (0.035 + 0.03 * hash(n)) + hash(n * 3.1));
    float2 at = float2(hash(n * 7.7) * size.x + sin(t * 1.2 + n * 2.0) * 6.0, size.y * (0.93 - rise * 0.95));
    float r = 2.5 + 5.0 * hash(n * 5.3);
    float d = distance(p, at);
    float ring = smoothstep(r + 0.8, r, d) * (0.16 + 0.55 * smoothstep(r - 2.2, r - 0.6, d));
    color = mix(color, float3(1.0), ring * smoothstep(0.0, 0.08, rise) * smoothstep(1.0, 0.86, rise));
  }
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
