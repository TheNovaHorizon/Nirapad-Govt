# Base-map layer: land outline (Natural Earth, 1:110m)

- File: `land-110m.geojson`, one MultiPolygon feature, coordinates in WGS 84 (EPSG:4326).
- Data origin: Natural Earth land polygons at 1:110m, as packaged by `world-atlas@2.0.2` (`land-110m.json`).
  Natural Earth data is in the public domain. The `world-atlas` package code is ISC-licensed (Copyright 2012-2019 Michael Bostock).
- Conversion: `topojson-client@3.1.0` `feature(topology, topology.objects.land)`, written as a GeoJSON FeatureCollection.
- Use: coarse land outline only. Not a street, boundary or place-name map. Detailed basemaps still need a licensed PMTiles file (see `config/basemap.json`).
- Verify before relying on the licence in a public release: confirm the Natural Earth public-domain statement against naturalearthdata.com.
