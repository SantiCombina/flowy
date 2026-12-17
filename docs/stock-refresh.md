# Avisos de stock en desarrollo

La aplicación recibe un `POST` firmado en `/api/internal/stock-import` después de cada fase verificada. El aviso invalida la caché del negocio. Cuando Pusher está habilitado, también pide actualizar las pantallas del dueño y sus vendedores activos.

1. En el archivo privado que usa el operador, configurá `STOCK_IMPORT_NOTIFY_URL` con el origen de la aplicación, por ejemplo `http://127.0.0.1:3000`. Usá el puerto real, sin ruta ni redirecciones. Fuera de loopback se exige HTTPS.
2. Verificá que el operador y la aplicación usen el mismo `PAYLOAD_SECRET` y la misma base. La firma incluye host, puerto y nombre de la base mediante una huella. Los relojes deben coincidir dentro de un minuto.
3. En desarrollo se omite la publicación de estos avisos por defecto. Para probarlos en vivo usá una aplicación Pusher exclusiva de pruebas, con las claves del servidor y del navegador correspondientes, y activá `STOCK_DEV_PUSHER=true` en el servidor. Reiniciá Next.js después de cambiar la configuración.

Un `401` indica firma o destino inválido. Ante un `503`, revisá la configuración del servidor y el servicio de avisos. Si la carga ya fue confirmada, repetí solo el aviso. El importador local admite `notify` con el mismo plan aprobado, destino y digest. La ausencia de URL deja el aviso pendiente.

## Pruebas sin credenciales

Ejecutá ambas pruebas desde la raíz del proyecto con las dependencias instaladas.

```powershell
node --test scripts/check-stock-refresh.mjs
pnpm.cmd exec tsx --test scripts/stock-import-notify-tests.ts
```

Estas pruebas usan datos ficticios, HTTP de loopback y dobles de caché y Pusher. Funcionan sin el importador privado, Next.js en ejecución ni base de datos.

Para verificar bloqueos y rollback, ejecutá `node scripts/check-stock-postgres.mjs RUTA_AL_BIN_DE_POSTGRES`. Necesitás `initdb`, `postgres` y `pg_ctl` en esa carpeta. La prueba crea un clúster temporal en loopback y lo elimina al terminar. No usa la URL de la aplicación.
