/** Map.set that drops the least recently written entry once `max` is reached, so a cache cannot grow without end. */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
    map.delete(key);
    if (map.size >= max) map.delete(map.keys().next().value as K);
    map.set(key, value);
}
