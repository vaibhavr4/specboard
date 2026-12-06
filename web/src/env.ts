// Must be imported before Excalidraw: tells it to load fonts from our own origin instead of a CDN.
(window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/';
export {};
