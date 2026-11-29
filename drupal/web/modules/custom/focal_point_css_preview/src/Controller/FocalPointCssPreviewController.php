<?php

namespace Drupal\focal_point_css_preview\Controller;

use Drupal\Core\Ajax\AjaxResponse;
use Drupal\Core\Ajax\OpenDialogCommand;
use Drupal\Core\Url;
use Drupal\focal_point\Controller\FocalPointPreviewController;
use Drupal\focal_point\Plugin\ImageEffect\FocalPointScaleAndCropImageEffect;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * Previews focal point image styles by cropping the original image with CSS.
 *
 * The parent generates every style for the unsaved focal point: slow in the
 * guest, and written into the files public pages use.
 */
class FocalPointCssPreviewController extends FocalPointPreviewController {

  /**
   * The focal point manager.
   *
   * @var \Drupal\focal_point\FocalPointManagerInterface
   */
  protected $focalPointManager;

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container) {
    $controller = parent::create($container);
    $controller->focalPointManager = $container->get('focal_point.manager');
    return $controller;
  }

  /**
   * {@inheritdoc}
   */
  public function content($fid, $focal_point_value) {
    $file = $this->fileStorage->load($fid);
    $uri = $file->getFileUri();
    $image = $this->imageFactory->get($uri);
    $width = $image->getWidth();
    $height = $image->getHeight();
    // Without dimensions there is no crop to compute (and none to generate).
    $valid = $image->isValid() && $width && $height;
    if (!$valid) {
      $this->logger->warning('Source image with fid=%fid not confirmed as valid.', ['%fid' => $fid]);
    }

    $styles = $this->getFocalPointImageStyles();
    if (empty($styles)) {
      // There are no styles that use a focal point effect to preview.
      $image_styles_url = Url::fromRoute('entity.image_style.collection')->toString();
      $this->messenger()->addWarning(
        $this->t('You must have at least one <a href=":url">image style</a> defined that uses a focal point effect in order to preview.',
          [':url' => $image_styles_url]
        )
      );
    }

    // Invalid values become 0, as in Focal Point.
    [$x, $y] = array_map('floatval', explode('x', $focal_point_value)) + [0, 0];
    $focal_point = $this->focalPointManager->relativeToAbsolute($x, $y, (int) $width, (int) $height);
    $derivative_images = [];

    foreach ($valid ? $styles : [] as $style) {
      $size = NULL;
      foreach ($style->getEffects() as $effect) {
        if ($effect->getPluginId() === 'focal_point_scale_and_crop') {
          $size = $effect->getConfiguration()['data'];
          break;
        }
      }
      // The other focal point effects crop without scaling first (or to a
      // width only), so the position computed here would show the wrong area.
      if (!$size) {
        continue;
      }

      $resized = FocalPointScaleAndCropImageEffect::calculateResizeData($width, $height, $size['width'], $size['height']);
      // The thumbnail's height comes from the variable, which the JS raises for
      // the large preview. GD ignores EXIF orientation, so must the browser.
      $css = sprintf(
        'aspect-ratio: %1$d / %2$d; width: calc(var(--focal-point-preview-height, 8em) * %1$d / %2$d); height: auto; object-fit: cover; object-position: %3$.4F%% %4$.4F%%; image-orientation: none;',
        $size['width'],
        $size['height'],
        self::cropPosition($focal_point['x'], $width, $resized['width'], $size['width']),
        self::cropPosition($focal_point['y'], $height, $resized['height'], $size['height']),
      );

      $style_label = $style->get('label');
      $derivative_images[$style->getName()] = [
        'style' => $style_label,
        'url' => $file->createFileUrl(),
        'image' => [
          '#theme' => 'image',
          '#uri' => $uri,
          '#alt' => $this->t('Focal Point Preview: %label', ['%label' => $style_label]),
          '#attributes' => [
            'class' => ['focal-point-derivative-preview-image'],
            'style' => $css,
          ],
        ],
      ];
    }

    $output['focal_point_preview_page'] = [
      '#theme' => 'focal_point_preview_page',
      '#original_image' => [
        '#theme' => 'image',
        '#uri' => $uri,
        '#alt' => $this->t('Focal Point Preview Image'),
        '#attributes' => [
          'id' => 'focal-point-preview-image',
        ],
      ],
      '#derivative_images' => $derivative_images,
      '#focal_point' => $focal_point_value,
      '#preview_image_note' => $this->t('This preview image above may have been scaled to fit on the page.'),
      '#derivative_image_note' => $derivative_images ? $this->t('Click an image to see a larger preview. You may need to scroll horizontally for more image styles.') : '',
      '#attached' => ['library' => ['focal_point_css_preview/preview']],
    ];

    $options = [
      'dialogClass' => 'popup-dialog-class',
      'width' => '80%',
    ];
    $response = new AjaxResponse();
    $response->addCommand(
      new OpenDialogCommand('#focal-point-preview', $this->t('Images preview'), $output, $options)
    );

    return $response;
  }

  /**
   * The object-position, on one axis, that shows the area the server crops.
   *
   * Follows FocalPointEffectBase::transformFocalPoint(), calculateAnchor() and
   * constrainCropArea().
   *
   * @param int $focal
   *   The focal point in pixels of the original image.
   * @param int $original
   *   The size of the original image.
   * @param int $resized
   *   The size the image is resized to before cropping.
   * @param int $target
   *   The size of the crop.
   *
   * @return float
   *   A percentage.
   */
  public static function cropPosition(int $focal, int $original, int $resized, int $target): float {
    // Nothing to crop on this axis.
    if ($resized <= $target) {
      return 50;
    }
    $anchor = (int) ((int) round($focal / $original * $resized) - $target / 2);

    return max(0, min($anchor, $resized - $target)) / ($resized - $target) * 100;
  }

}
