# Unión de productos internos y del catálogo

## Objetivo y alcance

Permitir unir dos o más productos del mismo vendedor, eligiendo un producto principal y revisando las variantes y existencias por sucursal antes de confirmar. La unión superficial mantiene los registros y las existencias separados y muestra una sola ficha en el catálogo. La unión completa consolida el inventario de las variantes equivalentes en el principal y conserva el historial de ventas, movimientos y pedidos.

## Unión superficial

Los productos mantienen sus identificadores, sus precios y su inventario. Se registra la relación con un producto principal y el catálogo publica una sola ficha para el grupo. Cada variante publicada debe conservar el identificador del producto interno y la clave de variante de origen; al comprar, el pedido y la reserva deben usar ambos identificadores de origen, no el del producto principal. Las variantes equivalentes procedentes de distintos productos se mantienen identificables para que el stock mostrado corresponda al que realmente se puede reservar. Las fichas anteriores deben dejar de estar publicadas tras la sincronización, sin borrar pedidos ni referencias históricas.

## Unión completa

Se comparan variantes por sus atributos normalizados y sucursal. La revisión muestra qué cantidades se sumarán, qué variantes se añadirán y cualquier conflicto de precio o datos comerciales. El producto principal conserva sus datos en caso de conflicto; las variantes que no existan se incorporan sin perder sus datos. Los productos secundarios se conservan como registros históricos inactivos y vinculados al principal, para no romper ventas, movimientos, códigos ni pedidos previos. No deben publicarse ni recibir nuevas operaciones de inventario como productos activos.

La operación debe rechazar productos con reservas o pedidos activos que hagan inseguro trasladar el inventario. Debe impedir duplicaciones por reintentos o modificaciones concurrentes y aplicar los cambios de inventario de manera atómica. Las referencias antiguas deben seguir siendo consultables; cualquier redirección para nuevas operaciones debe distinguirse de las consultas históricas.

## Restricciones y seguridad

- Solo pueden unirse productos del mismo vendedor; se validan identificadores, permisos y pertenencia en el servidor.
- Un producto no puede pertenecer a grupos contradictorios, formar ciclos ni fusionarse consigo mismo.
- La previsualización se vuelve a validar al confirmar; los conflictos de cambios concurrentes deben impedir la operación.
- No se alteran las cantidades históricas ni se devuelve stock de reservas durante la unión.
- Los cambios en el esquema de Prisma requieren migración y generación del cliente.

## Comprobación

Verificar ambos modos con varias sucursales, variantes equivalentes y diferentes, productos de distintos vendedores y precios conflictivos. Probar el flujo completo de catálogo: sincronización, visualización de una ficha, selección de variante, reserva sobre el producto de origen y liberación de reserva. Para la unión completa, comprobar suma exacta, preservación del historial, bloqueo ante reservas activas y reintentos sin duplicación. Probar errores y concurrencia, además de las compilaciones de los proyectos afectados.
