from .adsb import AdsbMission
from .aprs import AprsMission
from .ism import InvestigateMission, IsmMission
from .meters import MetersMission
from .spectrum import SpectrumMission
from .sweep import SweepMission

MISSIONS = {m.type: m for m in (SpectrumMission, IsmMission, MetersMission, AdsbMission,
                                AprsMission, SweepMission, InvestigateMission)}
