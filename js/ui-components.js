(function (global) {
  'use strict';

  const TOAST_ICONS = {
    success: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>',
    error: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>',
    warning: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>',
    info: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>'
  };

  function ensureToastContainer() {
    let el = document.getElementById('uiToastContainer');
    if (!el) {
      el = document.createElement('div');
      el.id = 'uiToastContainer';
      el.className = 'ui-toast-container';
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    return el;
  }

  function inferToastType(msg) {
    const s = String(msg || '').toLowerCase();
    if (/^\s*(❌|⚠️|warning)/.test(s) || /(error|failed|invalid|unable|cannot|exceeds|not found|denied|rejected|mismatch|do not match|missing)/.test(s)) {
      return /(warning|exceeds|please|select|missing)/.test(s) && !/(error|failed|denied|rejected)/.test(s) ? 'warning' : 'error';
    }
    if (/(please |must be|required|choose a|enter a valid)/.test(s)) {
      return 'warning';
    }
    if (/(✅|🎉|success|saved|updated|deleted|created|approved|verified|published|recorded|copied|uploaded|sent|unlocked|completed)/.test(s)) {
      return 'success';
    }
    return 'info';
  }

  function cleanToastMessage(msg) {
    return String(msg ?? '').replace(/^\s*(?:✅|❌|⚠️|🎉|🔒)\s*/g, '').trim();
  }

  const AppToast = {
    show(message, typeOrOptions) {
      const opts = typeof typeOrOptions === 'string'
        ? { type: typeOrOptions }
        : (typeOrOptions || {});
      const type = opts.type || inferToastType(message);
      const duration = typeof opts.duration === 'number' ? opts.duration : (type === 'error' ? 5200 : 3800);

      if (!document.body) {
        document.addEventListener('DOMContentLoaded', () => AppToast.show(message, opts), { once: true });
        return;
      }

      const container = ensureToastContainer();
      const toast = document.createElement('div');
      toast.className = `ui-toast ui-toast--${type}`;
      toast.setAttribute('role', type === 'error' ? 'alert' : 'status');

      const icon = document.createElement('span');
      icon.className = 'ui-toast-icon';
      icon.innerHTML = TOAST_ICONS[type] || TOAST_ICONS.info;

      const body = document.createElement('div');
      body.className = 'ui-toast-body';
      body.textContent = cleanToastMessage(message);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'ui-toast-close';
      closeBtn.setAttribute('aria-label', 'Dismiss notification');
      closeBtn.innerHTML = '&times;';

      const dismiss = () => {
        toast.classList.remove('is-visible');
        setTimeout(() => toast.remove(), 220);
      };
      closeBtn.addEventListener('click', dismiss);

      toast.appendChild(icon);
      toast.appendChild(body);
      toast.appendChild(closeBtn);
      container.appendChild(toast);

      requestAnimationFrame(() => toast.classList.add('is-visible'));
      if (duration > 0) {
        setTimeout(dismiss, duration);
      }
      return toast;
    },
    success(msg, opts) { return AppToast.show(msg, { ...(opts || {}), type: 'success' }); },
    error(msg, opts) { return AppToast.show(msg, { ...(opts || {}), type: 'error' }); },
    warning(msg, opts) { return AppToast.show(msg, { ...(opts || {}), type: 'warning' }); },
    info(msg, opts) { return AppToast.show(msg, { ...(opts || {}), type: 'info' }); }
  };

  function inferDialogVariant(msg) {
    const s = String(msg || '').toLowerCase();
    if (/(delete|remove|permanently|reject|deallocate|cannot be undone|warning)/.test(s)) return 'danger';
    return 'primary';
  }

  let uidCounter = 0;

  function getFocusableElements(container) {
    if (!container) return [];
    const selector = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return Array.from(container.querySelectorAll(selector)).filter((el) => {
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    });
  }

  function handleTabTrap(container, e) {
    if (e.key !== 'Tab') return;
    const focusables = getFocusableElements(container);
    if (focusables.length === 0) {
      e.preventDefault();
      container.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first || !container.contains(document.activeElement)) {
        e.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !container.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  }

  function restoreFocus(el) {
    if (el && typeof el.focus === 'function' && document.contains(el)) {
      try { el.focus(); } catch (_) {}
    }
  }

  function buildDialog({ mode, title, message, confirmText, cancelText, variant, defaultValue, placeholder, required, onConfirm, loadingText, closeOnEscape = true }) {
    return new Promise((resolve) => {
      const previousFocus = document.activeElement;
      const dialogUid = ++uidCounter;
      const titleId = `uiDialogTitle_${dialogUid}`;
      const bodyId = `uiDialogBody_${dialogUid}`;

      const resolvedVariant = variant || inferDialogVariant(message);
      const backdrop = document.createElement('div');
      backdrop.className = 'ui-dialog-backdrop';

      const dialog = document.createElement('div');
      dialog.className = `ui-dialog ui-dialog--${resolvedVariant}`;
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', titleId);
      dialog.setAttribute('aria-describedby', bodyId);
      dialog.tabIndex = -1;

      const header = document.createElement('div');
      header.className = 'ui-dialog-header';

      const headerMain = document.createElement('div');
      headerMain.className = 'ui-dialog-header-main';

      const badge = document.createElement('span');
      badge.className = 'ui-dialog-badge';
      badge.innerHTML = resolvedVariant === 'danger'
        ? TOAST_ICONS.warning
        : (resolvedVariant === 'success' ? TOAST_ICONS.success : TOAST_ICONS.info);

      const h3 = document.createElement('h3');
      h3.id = titleId;
      h3.className = 'ui-dialog-title';
      h3.textContent = title || (mode === 'prompt' ? 'Input Required' : (mode === 'alert' ? 'Notice' : 'Confirm Action'));

      headerMain.appendChild(badge);
      headerMain.appendChild(h3);

      const headerCloseBtn = document.createElement('button');
      headerCloseBtn.type = 'button';
      headerCloseBtn.className = 'ui-toast-close ui-dialog-close';
      headerCloseBtn.setAttribute('aria-label', 'Close dialog');
      headerCloseBtn.innerHTML = '&times;';

      header.appendChild(headerMain);
      header.appendChild(headerCloseBtn);

      const body = document.createElement('div');
      body.id = bodyId;
      body.className = 'ui-dialog-body';
      body.textContent = String(message || '').trim();

      let inputEl = null;
      let errEl = null;
      if (mode === 'prompt') {
        const wrap = document.createElement('div');
        wrap.className = 'ui-dialog-input-wrap';
        inputEl = document.createElement('input');
        inputEl.type = 'text';
        inputEl.className = 'ui-dialog-input';
        if (defaultValue !== undefined && defaultValue !== null) inputEl.value = String(defaultValue);
        if (placeholder) inputEl.placeholder = placeholder;
        errEl = document.createElement('div');
        errEl.className = 'ui-dialog-error';
        errEl.textContent = 'Please enter a valid value.';
        wrap.appendChild(inputEl);
        wrap.appendChild(errEl);
        body.appendChild(wrap);
      }

      const footer = document.createElement('div');
      footer.className = 'ui-dialog-footer';

      let cancelBtn = null;
      if (mode !== 'alert') {
        cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'ui-dialog-btn ui-dialog-btn-cancel';
        cancelBtn.textContent = cancelText || 'Cancel';
        footer.appendChild(cancelBtn);
      }

      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      const btnStyle = resolvedVariant === 'danger' ? 'danger' : (resolvedVariant === 'warning' ? 'warning' : 'primary');
      okBtn.className = `ui-dialog-btn ui-dialog-btn-${btnStyle}`;
      const origOkLabel = confirmText || (mode === 'alert' ? 'OK' : (resolvedVariant === 'danger' ? 'Confirm' : 'Proceed'));
      okBtn.textContent = origOkLabel;
      footer.appendChild(okBtn);

      dialog.appendChild(header);
      dialog.appendChild(body);
      dialog.appendChild(footer);
      backdrop.appendChild(dialog);
      document.body.appendChild(backdrop);

      let settled = false;
      let isSubmitting = false;

      const setLoadingState = (loading) => {
        isSubmitting = loading;
        okBtn.disabled = loading;
        okBtn.setAttribute('aria-busy', loading ? 'true' : 'false');
        if (cancelBtn) cancelBtn.disabled = loading;
        headerCloseBtn.disabled = loading;
        if (inputEl) inputEl.disabled = loading;
        okBtn.textContent = loading ? (loadingText || 'Processing...') : origOkLabel;
      };

      const finish = (val) => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKey);
        backdrop.classList.remove('is-open');
        setTimeout(() => {
          backdrop.remove();
          restoreFocus(previousFocus);
        }, 180);
        resolve(val);
      };

      const submitOk = async () => {
        if (settled || isSubmitting) return;
        let payload = true;
        if (mode === 'prompt') {
          const val = inputEl.value;
          if (required && !val.trim()) {
            errEl.style.display = 'block';
            inputEl.focus();
            return;
          }
          if (errEl) errEl.style.display = 'none';
          payload = val;
        } else if (mode === 'alert') {
          payload = undefined;
        }

        if (typeof onConfirm === 'function') {
          setLoadingState(true);
          try {
            const cbResult = await onConfirm(payload);
            if (cbResult === false) {
              setLoadingState(false);
              return;
            }
            finish(payload);
          } catch (err) {
            setLoadingState(false);
            AppToast.error(err && err.message ? err.message : 'Action failed.');
          }
          return;
        }

        setLoadingState(true);
        finish(payload);
      };

      const submitCancel = () => {
        if (settled || isSubmitting) return;
        if (mode === 'prompt') finish(null);
        else if (mode === 'alert') finish(undefined);
        else finish(false);
      };

      const onKey = (e) => {
        if (e.key === 'Escape') {
          if (closeOnEscape) submitCancel();
        } else if (e.key === 'Tab') {
          handleTabTrap(dialog, e);
        } else if (e.key === 'Enter' && (mode !== 'prompt' || document.activeElement === inputEl)) {
          if (document.activeElement !== cancelBtn && document.activeElement !== headerCloseBtn) {
            e.preventDefault();
            submitOk();
          }
        }
      };

      document.addEventListener('keydown', onKey);
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) submitCancel();
      });
      headerCloseBtn.addEventListener('click', submitCancel);
      if (cancelBtn) cancelBtn.addEventListener('click', submitCancel);
      okBtn.addEventListener('click', submitOk);

      requestAnimationFrame(() => {
        backdrop.classList.add('is-open');
        if (inputEl) {
          inputEl.focus();
          inputEl.select();
        } else {
          okBtn.focus();
        }
      });
    });
  }

  const AppDialog = {
    confirm(messageOrOpts, maybeOpts) {
      const opts = typeof messageOrOpts === 'string'
        ? { ...(maybeOpts || {}), message: messageOrOpts }
        : (messageOrOpts || {});
      return buildDialog({ ...opts, mode: 'confirm' });
    },
    prompt(messageOrOpts, defaultValueOrOpts, maybeOpts) {
      const opts = typeof messageOrOpts === 'string'
        ? (typeof defaultValueOrOpts === 'object' && defaultValueOrOpts !== null
            ? { ...defaultValueOrOpts, message: messageOrOpts }
            : { ...(maybeOpts || {}), message: messageOrOpts, defaultValue: defaultValueOrOpts })
        : (messageOrOpts || {});
      return buildDialog({ ...opts, mode: 'prompt' });
    },
    alert(messageOrOpts, maybeOpts) {
      const opts = typeof messageOrOpts === 'string'
        ? { ...(maybeOpts || {}), message: messageOrOpts }
        : (messageOrOpts || {});
      return buildDialog({ ...opts, mode: 'alert' });
    }
  };

  let activeDrawerBackdrop = null;
  let activeDrawerKeyHandler = null;
  let activeDrawerPrevFocus = null;
  let activeDrawerOnClose = null;

  const DetailDrawer = {
    open({ title, subtitle, bodyHtml, footerHtml, onClose } = {}) {
      const preservedFocus = activeDrawerBackdrop ? activeDrawerPrevFocus : document.activeElement;
      DetailDrawer.close({ skipFocusRestore: true });
      activeDrawerPrevFocus = preservedFocus;
      activeDrawerOnClose = typeof onClose === 'function' ? onClose : null;

      const drawerTitleId = `uiDrawerTitle_${++uidCounter}`;
      const backdrop = document.createElement('div');
      backdrop.className = 'ui-drawer-backdrop is-open';

      const drawer = document.createElement('aside');
      drawer.className = 'ui-drawer';
      drawer.setAttribute('role', 'dialog');
      drawer.setAttribute('aria-modal', 'true');
      drawer.setAttribute('aria-labelledby', drawerTitleId);
      drawer.tabIndex = -1;

      drawer.innerHTML = `
        <div class="ui-drawer-header">
          <div>
            <h3 id="${drawerTitleId}" class="ui-dialog-title" style="margin:0;"></h3>
            ${subtitle ? '<p style="margin:4px 0 0 0; font-size:0.82rem; color:#64748b;"></p>' : ''}
          </div>
          <button type="button" class="ui-toast-close ui-drawer-close-btn" aria-label="Close panel" style="font-size:1.35rem; padding:4px 8px;">&times;</button>
        </div>
        <div class="ui-drawer-body"></div>
        ${footerHtml ? `<div class="ui-drawer-footer">${footerHtml}</div>` : ''}
      `;

      drawer.querySelector('.ui-dialog-title').textContent = title || 'Details';
      const subEl = drawer.querySelector('.ui-drawer-header p');
      if (subEl && subtitle) subEl.textContent = subtitle;
      drawer.querySelector('.ui-drawer-body').innerHTML = bodyHtml || '';

      const closeHandler = () => {
        DetailDrawer.close();
      };

      const closeBtn = drawer.querySelector('.ui-drawer-close-btn');
      closeBtn.addEventListener('click', closeHandler);
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeHandler();
      });

      activeDrawerKeyHandler = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeHandler();
        } else if (e.key === 'Tab') {
          handleTabTrap(drawer, e);
        }
      };
      document.addEventListener('keydown', activeDrawerKeyHandler);

      backdrop.appendChild(drawer);
      document.body.appendChild(backdrop);
      activeDrawerBackdrop = backdrop;

      if (global.lucide) global.lucide.createIcons();
      requestAnimationFrame(() => closeBtn.focus());
      return drawer;
    },
    close(options = {}) {
      if (activeDrawerKeyHandler) {
        document.removeEventListener('keydown', activeDrawerKeyHandler);
        activeDrawerKeyHandler = null;
      }
      if (activeDrawerBackdrop) {
        activeDrawerBackdrop.remove();
        activeDrawerBackdrop = null;
      }
      const onCloseCb = activeDrawerOnClose;
      activeDrawerOnClose = null;
      if (!options.skipFocusRestore) {
        restoreFocus(activeDrawerPrevFocus);
        activeDrawerPrevFocus = null;
        if (typeof onCloseCb === 'function') onCloseCb();
      }
    }
  };

  const UiRender = {
    escapeHtml(val) {
      return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    },
    drawerSection(title, rows) {
      const itemsHtml = (rows || []).map(([label, value]) => `
        <div class="ui-mc-field">
          <span class="ui-mc-label">${UiRender.escapeHtml(label)}</span>
          <div class="ui-mc-val">${value == null || value === '' ? '—' : value}</div>
        </div>
      `).join('');
      return `
        <div class="ui-drawer-section">
          <h4 class="ui-drawer-section-title">${UiRender.escapeHtml(title)}</h4>
          <div class="ui-drawer-kv-grid">${itemsHtml}</div>
        </div>
      `;
    }
  };

  const UiPagination = {
    paginate(items, page = 1, pageSize = 15) {
      const list = Array.isArray(items) ? items : [];
      const total = list.length;
      const size = Math.max(1, parseInt(pageSize, 10) || 15);
      const totalPages = Math.max(1, Math.ceil(total / size));
      const safePage = Math.min(Math.max(1, parseInt(page, 10) || 1), totalPages);
      const startIdx = (safePage - 1) * size;
      const endIdx = Math.min(total, startIdx + size);
      return {
        slice: list.slice(startIdx, endIdx),
        page: safePage,
        pageSize: size,
        totalPages,
        total,
        startIdx,
        endIdx
      };
    },
    render(containerOrId, meta, onPageChange) {
      const el = typeof containerOrId === 'string'
        ? document.getElementById(containerOrId)
        : containerOrId;
      if (!el) return;
      if (!meta || meta.total === 0) {
        el.innerHTML = '';
        el.style.display = 'none';
        return;
      }
      el.style.display = 'flex';
      el.className = 'ui-pagination-bar';

      const from = meta.startIdx + 1;
      const to = meta.endIdx;
      const maxButtons = 5;
      let startPage = Math.max(1, meta.page - 2);
      let endPage = Math.min(meta.totalPages, startPage + maxButtons - 1);
      if (endPage - startPage + 1 < maxButtons) {
        startPage = Math.max(1, endPage - maxButtons + 1);
      }

      const pages = [];
      for (let p = startPage; p <= endPage; p++) {
        pages.push(`<button type="button" class="ui-page-btn ${p === meta.page ? 'is-active' : ''}" data-ui-page="${p}" aria-label="Page ${p}">${p}</button>`);
      }

      el.innerHTML = `
        <span class="tabular-nums">Showing <strong>${from}–${to}</strong> of <strong>${meta.total}</strong> record(s)</span>
        ${meta.totalPages > 1 ? `
          <div class="ui-pagination-controls">
            <button type="button" class="ui-page-btn" data-ui-page="${meta.page - 1}" ${meta.page <= 1 ? 'disabled' : ''} aria-label="Previous page">&lsaquo; Prev</button>
            ${pages.join('')}
            <button type="button" class="ui-page-btn" data-ui-page="${meta.page + 1}" ${meta.page >= meta.totalPages ? 'disabled' : ''} aria-label="Next page">Next &rsaquo;</button>
          </div>
        ` : ''}
      `;

      el.querySelectorAll('[data-ui-page]').forEach(btn => {
        btn.addEventListener('click', () => {
          const next = parseInt(btn.getAttribute('data-ui-page'), 10);
          if (!Number.isNaN(next) && next !== meta.page && typeof onPageChange === 'function') {
            onPageChange(next);
          }
        });
      });
    }
  };

  global.AppToast = AppToast;
  global.AppDialog = AppDialog;
  global.ConfirmDialog = AppDialog;
  global.DetailDrawer = DetailDrawer;
  global.UiRender = UiRender;
  global.UiPagination = UiPagination;
})(window);
