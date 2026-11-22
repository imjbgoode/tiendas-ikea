# tiendas IKEA. — V12 online

Aplicación de sorteo de tiendas: **GitHub Pages** (interfaz pública de consulta) y **Supabase** (historial compartido, acceso restringido a edición). Incluye rondas de hasta tres tiendas, continuidad de hasta dos tiendas hacia la ronda siguiente, deshacer/rehacer, importación JSON/JS y copias JSON/CSV.

## Código de la web
- `index.html`: interfaz rosa, panel y vista de proyección.
- `app.js`: lógica, autenticación y comunicación con Supabase.
- `config.js`: URL y clave PUBLICABLE de Supabase. Configurar después de crear el proyecto.

## Configuración y despliegue
La guía completa de implementación se entrega por separado en `handoff_privado/` **y no debe publicarse**. Los datos corporativos solo deben publicarse con autorización interna. La URL de GitHub Pages será pública, y cualquier visitante podrá consultar el sorteo; únicamente editores autorizados podrán escribir.

**Estado:** código base entregado para configuración, auditoría, pruebas y despliegue. No hay un proyecto Supabase ni un sitio GitHub Pages configurados dentro de este paquete.
