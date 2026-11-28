// Keep the native select as the source of the existing filtering state.
(() => {
    const select = document.getElementById('sortSelect');
    if (!select) return;

    const dropdown = document.createElement('div');
    dropdown.className = 'product-sort';
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'sort-select';
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', 'productSortOptions');
    const menu = document.createElement('div');
    menu.id = 'productSortOptions';
    menu.className = 'product-sort-options';
    menu.hidden = true;

    const sync = () => {
        trigger.textContent = select.selectedOptions[0].textContent;
        trigger.setAttribute('aria-label', `Sắp xếp: ${trigger.textContent}`);
        Array.from(menu.children).forEach((button, index) => {
            button.setAttribute('aria-pressed', String(index === select.selectedIndex));
        });
    };
    const close = () => {
        menu.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
    };
    Array.from(select.options).forEach(option => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = option.textContent;
        button.addEventListener('click', () => {
            select.value = option.value;
            sync();
            close();
            trigger.focus();
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        menu.append(button);
    });
    trigger.addEventListener('click', () => {
        sync();
        menu.hidden = !menu.hidden;
        trigger.setAttribute('aria-expanded', String(!menu.hidden));
    });
    dropdown.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            close();
            trigger.focus();
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            sync();
            menu.hidden = false;
            trigger.setAttribute('aria-expanded', 'true');
            const buttons = Array.from(menu.children);
            const current = buttons.indexOf(document.activeElement);
            const next = current < 0 ? select.selectedIndex
                : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
            buttons[next].focus();
        }
    });
    document.addEventListener('click', event => {
        if (!dropdown.contains(event.target)) close();
    });
    dropdown.addEventListener('focusout', event => {
        if (!dropdown.contains(event.relatedTarget)) close();
    });
    select.addEventListener('change', sync);
    document.addEventListener('DOMContentLoaded', sync);
    dropdown.append(trigger, menu);
    select.after(dropdown);
    select.hidden = true;
    sync();
})();
