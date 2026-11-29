/**
 * @file
 * Crops the large preview image like the clicked thumbnail.
 *
 * Focal Point's script copies only the thumbnail's src, which here is always the
 * original image.
 */

(function (Drupal, once) {
  Drupal.behaviors.focalPointCssPreview = {
    attach(context) {
      // Bound to the thumbnails themselves: Focal Point's click handler there
      // stops the event from bubbling any further.
      once(
        'focal-point-css-preview',
        '.focal-point-derivative-preview',
        context,
      ).forEach((preview) => {
        preview.addEventListener('click', () => {
          const image = document.getElementById('focal-point-preview-image');
          image.setAttribute(
            'style',
            preview.querySelector('img').getAttribute('style'),
          );
          image.style.setProperty('--focal-point-preview-height', '500px');
        });
      });
    },
  };

  // Reset on the same events as Focal Point: a click elsewhere and Escape.
  function resetCrop() {
    document
      .getElementById('focal-point-preview-image')
      ?.removeAttribute('style');
  }
  window.addEventListener('click', resetCrop);
  window.addEventListener('keyup', (event) => {
    if (event.key === 'Escape') {
      resetCrop();
    }
  });
})(Drupal, once);
