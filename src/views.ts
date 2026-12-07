// Views the user saved: a name and the URL hash that recreates the view (scenarios, layer, camera, point). They are
// kept in the browser's localStorage, per region.

export interface SavedView { name: string; hash: string }

const KEY = 'geoflood.views';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function all(store: Store): Record<string, SavedView[]> {
  try {
    const data = JSON.parse(store.getItem(KEY) ?? '{}');
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/** The saved views of a region, in the order they were saved. */
export function savedViews(region: string, store: Store = localStorage): SavedView[] {
  const list = all(store)[region];
  return Array.isArray(list) ? list.filter(v => typeof v?.name === 'string' && typeof v?.hash === 'string') : [];
}

/** Save a view under a name; a view of the same name is replaced. Returns the region's views. */
export function saveView(region: string, view: SavedView, store: Store = localStorage): SavedView[] {
  const data = all(store);
  const list = savedViews(region, store).filter(v => v.name !== view.name);
  list.push(view);
  data[region] = list;
  store.setItem(KEY, JSON.stringify(data));
  return list;
}

/** Remove the view of that name. Returns the region's views. */
export function deleteView(region: string, name: string, store: Store = localStorage): SavedView[] {
  const data = all(store);
  const list = savedViews(region, store).filter(v => v.name !== name);
  data[region] = list;
  store.setItem(KEY, JSON.stringify(data));
  return list;
}
