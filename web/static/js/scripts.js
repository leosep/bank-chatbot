document.addEventListener('DOMContentLoaded', () => {
    // Abre/cierra el editor de una llamada (fila desplegable bajo cada registro).
    document.querySelectorAll('[data-toggle-editor]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const row = document.getElementById(btn.dataset.toggleEditor);
            if (!row) return;
            row.hidden = !row.hidden;
            document.querySelectorAll(`[data-toggle-editor="${btn.dataset.toggleEditor}"]`)
                .forEach((b) => b.setAttribute('aria-expanded', String(!row.hidden)));
            if (!row.hidden) {
                const field = row.querySelector('textarea, select');
                if (field) field.focus();
            }
        });
    });

    // Los avisos de éxito desaparecen solos.
    document.querySelectorAll('.alert-success').forEach((el) => {
        setTimeout(() => { el.style.transition = 'opacity .4s'; el.style.opacity = '0'; }, 4000);
        setTimeout(() => el.remove(), 4500);
    });
});
