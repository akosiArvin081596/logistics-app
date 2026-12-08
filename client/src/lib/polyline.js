// Google's encoded polyline text (precision 5) as map points, for the fleet
// tracking page's route lines (lib/polyline.js encodes them on the server).
// Anything that isn't polyline text, or ends mid-value, gives no points.

const POLYLINE_RE = /^[\x3f-\x7e]{2,40000}$/
const PRECISION = 1e5

export function decodePolyline(text) {
  if (typeof text !== 'string' || !POLYLINE_RE.test(text)) return []
  const points = []
  let i = 0
  let lat = 0
  let lng = 0
  const next = () => {
    let shift = 0
    let result = 0
    let b
    do {
      if (i >= text.length || shift > 30) return null
      b = text.charCodeAt(i++) - 63
      result |= (b & 0x1f) << shift
      shift += 5
    } while (b >= 0x20)
    return result & 1 ? ~(result >> 1) : result >> 1
  }
  while (i < text.length) {
    const dLat = next()
    const dLng = next()
    if (dLat === null || dLng === null) return []
    lat += dLat
    lng += dLng
    const p = { lat: lat / PRECISION, lng: lng / PRECISION }
    if (Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) return []
    points.push(p)
  }
  return points.length >= 2 ? points : []
}
