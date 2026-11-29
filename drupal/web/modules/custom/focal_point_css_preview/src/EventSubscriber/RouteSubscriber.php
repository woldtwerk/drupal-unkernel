<?php

namespace Drupal\focal_point_css_preview\EventSubscriber;

use Drupal\Core\Routing\RouteSubscriberBase;
use Drupal\focal_point_css_preview\Controller\FocalPointCssPreviewController;
use Symfony\Component\Routing\RouteCollection;

/**
 * Points Focal Point's preview route at the CSS preview.
 */
class RouteSubscriber extends RouteSubscriberBase {

  /**
   * {@inheritdoc}
   */
  protected function alterRoutes(RouteCollection $collection) {
    // Only the controller: the access check stays Focal Point's.
    $collection->get('focal_point.preview')
      ?->setDefault('_controller', FocalPointCssPreviewController::class . '::content');
  }

}
