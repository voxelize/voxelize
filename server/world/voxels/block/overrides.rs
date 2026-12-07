use serde::{Deserialize, Serialize};

use super::Block;

/// INIT key: the world's block overrides, as [`BlockOverride`]s.
pub const BLOCK_OVERRIDES_INIT_KEY: &str = "blockOverrides";

/// A change one world makes to a block of the server's registry, for itself
/// alone: what it lets through, how it meshes, how light crosses it. The
/// server keeps one registry for every world; a world that wants a block
/// drawn another way (ice you can see into, a glass wall that draws its
/// panes where it joins, stained glass that colours torchlight) declares an
/// override with [`World::set_block_overrides`](crate::World::set_block_overrides)
/// instead of changing the block for every world.
///
/// The world meshes and lights with the overridden blocks, and its INIT
/// carries the list (`blockOverrides`), so a client applies the same change
/// to its copy of the registry before its materials and its mesh workers see
/// it: the server's mesh and a client's local remesh agree. A field left
/// `None` keeps the block's own value.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockOverride {
    /// The block's registry name (any case).
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_see_through: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_opaque: Option<bool>,
    /// px, py, pz, nx, ny, nz, as [`Block::is_transparent`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_transparent: Option<[bool; 6]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transparent_standalone: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub light_attenuation: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub light_filter: Option<[u8; 3]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occludes_fluid: Option<bool>,
    /// Light the block's faces continuously ([`Block::smooth_light`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smooth_light: Option<bool>,
    /// For a connected block: whether its frame's clear interior is left
    /// undrawn where faces join (`ConnectedFrame::clear_interior`). `false`
    /// draws a joined wall's panes, so a glass shader has a surface there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connected_clear_interior: Option<bool>,
    /// For a connected block with a clear interior: a texel of its texture
    /// known to be clear (`ConnectedFrame::clear_texel`). The joined faces'
    /// clear inside is then drawn as quads sampling only that texel: the
    /// same look, and a surface for a glass shading, without the texture's
    /// glints repeating on every block.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connected_clear_texel: Option<[u32; 2]>,
}

impl BlockOverride {
    /// An override of the block named `name` that changes nothing yet.
    pub fn new(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            ..Default::default()
        }
    }

    /// Drawn see-through (and so not opaque, transparent on every side): the
    /// usual declaration of a block you can see into.
    pub fn see_through(mut self) -> Self {
        self.is_see_through = Some(true);
        self.is_opaque = Some(false);
        self.is_transparent = Some([true; 6]);
        self
    }

    pub fn light_attenuation(mut self, light_attenuation: u8) -> Self {
        self.light_attenuation = Some(light_attenuation);
        self
    }

    pub fn light_filter(mut self, light_filter: [u8; 3]) -> Self {
        self.light_filter = Some(light_filter);
        self
    }

    pub fn smooth_light(mut self, smooth_light: bool) -> Self {
        self.smooth_light = Some(smooth_light);
        self
    }

    pub fn occludes_fluid(mut self, occludes_fluid: bool) -> Self {
        self.occludes_fluid = Some(occludes_fluid);
        self
    }

    pub fn connected_clear_interior(mut self, clear_interior: bool) -> Self {
        self.connected_clear_interior = Some(clear_interior);
        self
    }

    pub fn connected_clear_texel(mut self, texel: [u32; 2]) -> Self {
        self.connected_clear_texel = Some(texel);
        self
    }

    /// Writes the override's fields into `block`.
    pub fn apply_to(&self, block: &mut Block) {
        if let Some(value) = self.is_see_through {
            block.is_see_through = value;
        }
        if let Some(value) = self.is_opaque {
            block.is_opaque = value;
        }
        if let Some(value) = self.is_transparent {
            block.is_transparent = value;
        }
        if let Some(value) = self.transparent_standalone {
            block.transparent_standalone = value;
        }
        if let Some(value) = self.light_attenuation {
            block.light_attenuation = value;
        }
        if let Some(value) = self.light_filter {
            block.light_filter = value;
        }
        if let Some(value) = self.occludes_fluid {
            block.occludes_fluid = value;
        }
        if let Some(value) = self.smooth_light {
            block.smooth_light = value;
        }
        if let (Some(value), Some(connected)) =
            (self.connected_clear_interior, block.connected.as_mut())
        {
            connected.clear_interior = value;
        }
        if let (Some(texel), Some(connected)) =
            (self.connected_clear_texel, block.connected.as_mut())
        {
            connected.clear_texel = Some(texel);
        }
    }
}
