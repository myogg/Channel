/**
 * Immersive gallery viewer for Telegram multi-image groups.
 * Single-image popovers and video previews remain unchanged.
 */
export function initImageLightbox(): void {
  const groups = Array.from(document.querySelectorAll<HTMLElement>('.image-list-container'))
    .map(container => ({
      cards: Array.from(container.querySelectorAll<HTMLButtonElement>('.image-preview-button')),
      images: Array.from(container.querySelectorAll<HTMLImageElement>('.modal-img')),
    }))
    .filter(group => group.cards.length > 1 && group.cards.length === group.images.length)
  if (!groups.length) return

  const dialog = document.createElement('dialog')
  dialog.className = 'channel-photo-viewer'
  dialog.setAttribute('aria-label', '照片查看器')
  dialog.innerHTML = [
    '<div class="channel-viewer-stage">',
    '<div class="channel-cube-scene"></div>',
    '<button class="channel-viewer-close" type="button" aria-label="关闭">×</button>',
    '<div class="channel-viewer-progress"><span></span></div>',
    '<div class="channel-viewer-counter" aria-live="polite"></div>',
    '<button class="channel-viewer-more" type="button" aria-label="更多操作" aria-expanded="false">•••</button>',
    '<div class="channel-viewer-menu" hidden><button type="button" data-action="save">保存图片</button><button type="button" data-action="share">分享</button></div>',
    '<button class="channel-viewer-hit channel-viewer-hit-prev" type="button" aria-label="上一张"></button>',
    '<button class="channel-viewer-hit channel-viewer-hit-next" type="button" aria-label="下一张"></button>',
    '</div>',
  ].join('')
  document.body.appendChild(dialog)

  const stage = dialog.querySelector<HTMLElement>('.channel-viewer-stage')!
  const scene = dialog.querySelector<HTMLElement>('.channel-cube-scene')!
  const progress = dialog.querySelector<HTMLElement>('.channel-viewer-progress span')!
  const counter = dialog.querySelector<HTMLElement>('.channel-viewer-counter')!
  const more = dialog.querySelector<HTMLButtonElement>('.channel-viewer-more')!
  const menu = dialog.querySelector<HTMLElement>('.channel-viewer-menu')!
  let photos: Array<{ src: string; alt: string }> = []
  let current = 0
  let radius = 180
  let theta = 0
  let direction = 0
  let animating = false
  let dragging = false
  let decided = false
  let gesture: 'turn' | 'close' | '' = ''
  let startX = 0
  let startY = 0
  let deltaX = 0
  let deltaY = 0
  let pointerStartedOnHit = false
  let suppressHitClick = false
  let timer = 0
  let progressAnimation: Animation | undefined

  const stopProgress = () => {
    window.clearTimeout(timer)
    progressAnimation?.cancel()
    progressAnimation = undefined
  }
  const updateCounter = () => { counter.textContent = (current + 1) + ' / ' + photos.length }

  const makeFace = (photo: { src: string; alt: string }) => {
    const face = document.createElement('div')
    face.className = 'channel-cube-face'
    const blur = document.createElement('img')
    blur.className = 'channel-face-blur'
    blur.src = photo.src
    blur.alt = ''
    blur.setAttribute('aria-hidden', 'true')
    const scrim = document.createElement('div')
    scrim.className = 'channel-face-scrim'
    const img = document.createElement('img')
    img.className = 'channel-face-image'
    img.src = photo.src
    img.alt = photo.alt
    img.draggable = false
    const caption = document.createElement('div')
    caption.className = 'channel-face-caption'
    caption.textContent = photo.alt
    face.appendChild(blur)
    face.appendChild(scrim)
    face.appendChild(img)
    face.appendChild(caption)
    const detect = () => face.classList.toggle('is-portrait', img.naturalHeight > img.naturalWidth)
    if (img.complete && img.naturalWidth) detect()
    else img.addEventListener('load', detect, { once: true })
    return face
  }

  const render = () => {
    radius = (stage.clientWidth || window.innerWidth) / 2
    scene.replaceChildren()
    const face = makeFace(photos[current])
    face.style.transform = 'rotateY(0deg) translateZ(' + radius + 'px)'
    scene.appendChild(face)
    scene.style.transform = 'translateZ(' + (-radius) + 'px) rotateY(0deg)'
    scene.style.opacity = '1'
    theta = 0
    updateCounter()
    startProgress()
  }

  const buildTurn = (d: number) => {
    stopProgress()
    radius = (stage.clientWidth || window.innerWidth) / 2
    direction = d
    scene.replaceChildren()
    const from = makeFace(photos[current])
    from.style.transform = 'rotateY(0deg) translateZ(' + radius + 'px)'
    const next = (current + d + photos.length) % photos.length
    const to = makeFace(photos[next])
    to.style.transform = 'rotateY(' + (d > 0 ? 90 : -90) + 'deg) translateZ(' + radius + 'px)'
    scene.appendChild(from)
    scene.appendChild(to)
  }

  const animateTo = (end: number, done: () => void) => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { done(); return }
    animating = true
    const animation = scene.animate([
      { transform: 'translateZ(' + (-radius) + 'px) rotateY(' + theta + 'deg)' },
      { transform: 'translateZ(' + (-radius) + 'px) rotateY(' + end + 'deg)' },
    ], { duration: 340, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' })
    animation.onfinish = () => { animation.cancel(); animating = false; done() }
  }

  const startProgress = () => {
    stopProgress()
    if (!dialog.open || animating || menu.hidden === false) return
    progress.style.transform = 'scaleX(0)'
    progressAnimation = progress.animate(
      [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }],
      { duration: 7000, easing: 'linear', fill: 'forwards' },
    )
    timer = window.setTimeout(() => turn(1), 7000)
  }

  const turn = (d: number) => {
    if (animating || photos.length < 2) return
    buildTurn(d)
    animateTo(d > 0 ? -90 : 90, () => {
      current = (current + d + photos.length) % photos.length
      render()
    })
  }

  const close = () => {
    if (!dialog.open) return
    stopProgress()
    menu.hidden = true
    more.setAttribute('aria-expanded', 'false')
    dialog.close()
  }

  groups.forEach(group => group.cards.forEach((card, index) => {
    card.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      photos = group.images.map(img => ({ src: img.currentSrc || img.src, alt: img.alt || '' }))
      current = index
      animating = false
      menu.hidden = true
      more.setAttribute('aria-expanded', 'false')
      dialog.showModal()
      requestAnimationFrame(render)
    })
  }))

  dialog.querySelector('.channel-viewer-close')?.addEventListener('click', close)
  dialog.addEventListener('click', event => { if (event.target === dialog) close() })
  dialog.addEventListener('cancel', event => { event.preventDefault(); close() })
  dialog.addEventListener('click', event => {
    const target = event.target as HTMLElement
    if (suppressHitClick && target.closest('.channel-viewer-hit')) {
      event.preventDefault()
      event.stopImmediatePropagation()
      suppressHitClick = false
    }
  }, true)
  dialog.querySelector('.channel-viewer-hit-prev')?.addEventListener('click', () => turn(-1))
  dialog.querySelector('.channel-viewer-hit-next')?.addEventListener('click', () => turn(1))

  more.addEventListener('click', event => {
    event.stopPropagation()
    menu.hidden = !menu.hidden
    more.setAttribute('aria-expanded', String(!menu.hidden))
    if (menu.hidden) startProgress()
    else stopProgress()
  })

  menu.addEventListener('click', async event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]')
    if (!button) return
    const photo = photos[current]
    menu.hidden = true
    more.setAttribute('aria-expanded', 'false')
    startProgress()
    if (button.dataset.action === 'save') {
      try {
        const response = await fetch(photo.src, { mode: 'cors' })
        const url = URL.createObjectURL(await response.blob())
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = 'image-' + String(current + 1).padStart(2, '0') + '.jpg'
        anchor.click()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      } catch { window.open(photo.src, '_blank', 'noopener') }
    } else if (navigator.share) {
      try { await navigator.share({ title: photo.alt || '图片', url: photo.src }) } catch {}
    } else if (navigator.clipboard) {
      try { await navigator.clipboard.writeText(photo.src) } catch {}
    }
  })

  document.addEventListener('keydown', event => {
    if (!dialog.open || animating) return
    if (event.key === 'ArrowRight') { event.preventDefault(); turn(1) }
    if (event.key === 'ArrowLeft') { event.preventDefault(); turn(-1) }
  })

  stage.addEventListener('pointerdown', event => {
    suppressHitClick = false
    const target = event.target as HTMLElement
    if (!dialog.open || animating || (target.closest('button') && !target.closest('.channel-viewer-hit'))) return
    pointerStartedOnHit = Boolean(target.closest('.channel-viewer-hit'))
    dragging = true
    decided = false
    gesture = ''
    deltaX = 0
    deltaY = 0
    startX = event.clientX
    startY = event.clientY
    stage.setPointerCapture(event.pointerId)
  })
  stage.addEventListener('pointermove', event => {
    if (!dragging || animating) return
    deltaX = event.clientX - startX
    deltaY = event.clientY - startY
    if (!decided) {
      if (Math.abs(deltaY) > Math.abs(deltaX) && deltaY > 34) { gesture = 'close'; decided = true; stopProgress() }
      else if (Math.abs(deltaX) > 8) { gesture = 'turn'; decided = true; buildTurn(deltaX < 0 ? 1 : -1) }
    }
    if (gesture === 'turn') {
      theta = deltaX / (stage.clientWidth || window.innerWidth) * 90
      scene.style.transform = 'translateZ(' + (-radius) + 'px) rotateY(' + theta + 'deg)'
    } else if (gesture === 'close') {
      scene.style.opacity = String(Math.max(0.2, 1 - Math.max(0, deltaY) / 420))
    }
  })

  const endGesture = () => {
    if (!dragging) return
    dragging = false
    if (gesture === 'turn') {
      if (Math.abs(theta) > 18) {
        const d = theta < 0 ? 1 : -1
        if (d !== direction) buildTurn(d)
        suppressHitClick = pointerStartedOnHit
        animateTo(d > 0 ? -90 : 90, () => { current = (current + d + photos.length) % photos.length; render() })
      } else animateTo(0, render)
    } else if (gesture === 'close') {
      if (deltaY > 90) close()
      else render()
    }
    gesture = ''
  }
  stage.addEventListener('pointerup', endGesture)
  stage.addEventListener('pointercancel', endGesture)
  dialog.addEventListener('close', () => { stopProgress(); scene.replaceChildren() })
}
