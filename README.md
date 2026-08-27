# WaleLink respaldo base

Este repositorio contiene los ZIPs originales de WaleLink, una versión corregida del ZIP con calentamiento y el código fuente mínimo necesario para seguir construyendo sobre la base existente.

## Contenido

- `zips/originales/`
  - ZIP original con calentamiento, guardado desde el backup previo al parche de hora.
  - ZIP original sin calentamiento.
- `zips/corregidos/`
  - ZIP con calentamiento corregido para mostrar/guardar horas de chats en `America/Lima`.
- `zips/extras/`
  - Extensión WaleLink disponible en la carpeta original.
- `source/backend/`
  - Backend original usado como base, sin `node_modules`, sin base de datos, sin `.env`, sin sesiones de WhatsApp.
- `source/frontend-public/`
  - Frontend público original del ZIP corregido.
- `runtime-assets/`
  - Archivos de apoyo del paquete ejecutable.

## Corrección aplicada

La corrección de hora evita que mensajes recibidos o enviados en chats aparezcan con horas movidas por UTC. El backend ahora guarda `last_at` y `created_at` de mensajes usando la zona `America/Lima`, y el frontend interpreta fechas SQLite tipo `YYYY-MM-DD HH:mm:ss` sin desplazar la hora.

## Archivos que no se suben

Por seguridad no se incluyen directamente en el código fuente:

- `.env`
- `config.json`
- `wavesend.db`
- `license.wl`
- `bootstrap-admin.txt`
- `.wwebjs_auth/`
- `.wwebjs_cache/`
- `node_modules/`

Los ZIPs originales pueden contener su estructura runtime original. Si se publican en un repositorio público, revisar primero si contienen datos sensibles.

## Cómo reconstruir desde source/backend

```powershell
cd source/backend
npm install
node --check server.js
npx pkg server.js --targets node18-win-x64 --output walelink.exe
```

Luego copiar `walelink.exe`, `runtime-assets/node_sqlite3.node`, `runtime-assets/iniciar.bat` y `source/frontend-public` dentro de la estructura final del paquete.

